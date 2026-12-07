"""Transcribe the final decoded soundtrack cut by cut. Input carries only timing."""
import json
import sys
import numpy as np
from faster_whisper import WhisperModel
from faster_whisper.audio import decode_audio

request = json.loads(sys.stdin.buffer.read(32000))
cuts = request["durations"]
selected_cuts = request["indices"]
timed_cuts = request.get("timedIndices", [])
if (not isinstance(cuts, list) or not 1 <= len(cuts) <= 200
        or any(type(ms) is not int or not 1000 <= ms <= 30000 for ms in cuts)
        or not 15000 <= sum(cuts) <= 600000 or request["model"] not in ("small.en", "medium.en")
        or not isinstance(selected_cuts, list) or not 1 <= len(selected_cuts) <= len(cuts)
        or any(type(i) is not int or i < 0 or i >= len(cuts) for i in selected_cuts)
        or len(set(selected_cuts)) != len(selected_cuts) or not isinstance(timed_cuts, list)
        or any(type(i) is not int or i not in selected_cuts for i in timed_cuts)):
    raise ValueError("Invalid timeline")

rate = 16000
pcm = decode_audio(sys.argv[1], sampling_rate=rate)
if abs(len(pcm) - sum(cuts) * 16) > rate // 10:
    raise ValueError("Incomplete final audio")
model = WhisperModel(request["model"], device="cpu", compute_type="int8", cpu_threads=2,
                     num_workers=1, local_files_only=True)
start = 0
result = []
for index, ms in enumerate(cuts):
    stop = start + ms * 16
    selected = pcm[start:stop]
    start = stop
    if index not in selected_cuts:
        continue
    # All-zero decoded PCM has no speech. Ambience goes through ASR.
    text = None
    if np.any(selected):
        timed = index in timed_cuts
        speech, _ = model.transcribe(np.pad(selected, (8000, 16000)), language="en", word_timestamps=timed,
                                     beam_size=5, condition_on_previous_text=False,
                                     vad_filter=True, vad_parameters={"min_silence_duration_ms": 200})
        segments = list(speech)
        text = " ".join(segment.text for segment in segments).strip()
        if timed:
            def local_ms(seconds):
                return min(ms, max(0, round((seconds - .5) * 1000)))
            words = [{"word": w.word, "fromMs": local_ms(w.start), "toMs": local_ms(w.end)}
                     for seg in segments for w in (seg.words or [])]
            text = {"text": text, "words": words}
    result.append(text)
print(json.dumps(result))
