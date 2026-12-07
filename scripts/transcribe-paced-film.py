"""Transcribe the final decoded soundtrack cut by cut. Input carries only timing."""
import json
import sys
import numpy as np
from faster_whisper import WhisperModel
from faster_whisper.audio import decode_audio

cuts = json.loads(sys.stdin.buffer.read(32000))
if (not isinstance(cuts, list) or not 1 <= len(cuts) <= 200
        or any(type(ms) is not int or not 1000 <= ms <= 30000 for ms in cuts)
        or not 15000 <= sum(cuts) <= 600000):
    raise ValueError("Invalid timeline")

rate = 16000
pcm = decode_audio(sys.argv[1], sampling_rate=rate)
if abs(len(pcm) - sum(cuts) * 16) > rate // 10:
    raise ValueError("Incomplete final audio")
model = WhisperModel("small.en", device="cpu", compute_type="int8", cpu_threads=2,
                     num_workers=1, local_files_only=True)
start = 0
result = []
for ms in cuts:
    stop = start + ms * 16
    selected = pcm[start:stop]
    # All-zero decoded PCM has no speech. Ambience goes through ASR.
    text = ""
    if np.any(selected):
        speech, _ = model.transcribe(np.pad(selected, (8000, 16000)), language="en",
                                     beam_size=5, condition_on_previous_text=False,
                                     vad_filter=True, vad_parameters={"min_silence_duration_ms": 200})
        text = " ".join(segment.text for segment in speech).strip()
    result.append(text)
    start = stop
print(json.dumps(result))
