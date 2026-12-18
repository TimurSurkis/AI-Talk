import { SAMPLE_RATE } from '../../domain/audio.js';

interface CaptureEvents {
  block(samples: Float32Array): void;
  end(): void;
  lost(): void;
  failed(): void;
}

export interface Microphone {
  stop(): void;
  dispose(): void;
}

export async function openMicrophone(signal: AbortSignal, events: CaptureEvents): Promise<Microphone> {
  let context: AudioContext | undefined;
  let stream: MediaStream | undefined;
  let input: MediaStreamAudioSourceNode | undefined;
  let worklet: AudioWorkletNode | undefined;
  let disposed = false;
  let stopping = false;
  const stopTracks = () => stream?.getTracks().forEach(track => track.stop());

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    stopTracks();
    input?.disconnect();
    worklet?.disconnect();
    worklet?.port.close();
    void context?.close().catch(() => {});
  }

  signal.addEventListener('abort', dispose, { once: true });
  try {
    signal.throwIfAborted();
    context = new AudioContext({ sampleRate: SAMPLE_RATE });
    await context.audioWorklet.addModule(new URL('./pcm-worklet.js', import.meta.url));
    signal.throwIfAborted();
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: { exact: 'default' },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      video: false,
    });
    if (signal.aborted) {
      stopTracks();
      signal.throwIfAborted();
    }

    input = context.createMediaStreamSource(stream);
    worklet = new AudioWorkletNode(context, 'pcm-capture', {
      channelCount: 1,
      channelCountMode: 'explicit',
      processorOptions: { blockSamples: SAMPLE_RATE / 10 },
    });
    worklet.port.onmessage = ({ data }: MessageEvent<Float32Array | 'end'>) => {
      if (data === 'end') {
        dispose();
        events.end();
      } else {
        events.block(data);
      }
    };
    worklet.onprocessorerror = () => {
      dispose();
      events.failed();
    };
    const track = stream.getAudioTracks()[0];
    track.addEventListener('ended', events.lost, { once: true });
    await context.resume();
    signal.throwIfAborted();
    if (track.readyState === 'ended') throw new Error('Microphone track ended');
    input.connect(worklet).connect(context.destination);

    return {
      stop() {
        if (stopping || disposed) return;
        stopping = true;
        stopTracks();
        // The worklet flushes its partial block before its end message on the same port.
        worklet!.port.postMessage('stop');
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  } finally {
    signal.removeEventListener('abort', dispose);
  }
}
