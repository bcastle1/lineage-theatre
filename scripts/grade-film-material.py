"""Apply a tracked black-fabric grade to the original YUV frames."""
import subprocess
import sys

import numpy as np


def exact(pipe, size):
    value = pipe.read(size)
    if len(value) != size:
        raise ValueError("Frame stream ended early")
    return np.frombuffer(value, dtype=np.uint8)


def blend(source, target, alpha):
    # An alpha of zero must keep the original decoded value exactly.
    strength = alpha.astype(np.uint32)
    value = (source.astype(np.uint32) * (255 - strength) + target * strength + 127) // 255
    out = value.astype(np.uint8)
    transparent = alpha == 0
    if not np.array_equal(out[transparent], source[transparent]):
        raise ValueError("Grade escaped its matte")
    return out


def grade(binary, source, matte, output, width, height, count, rate, clock):
    safe = [binary, "-hide_banner", "-nostdin", "-loglevel", "error", "-xerror", "-threads", "1"]
    pipes = []
    def decode(path, pixel_format):
        child = subprocess.Popen(safe + ["-protocol_whitelist", "file,pipe", "-i", path, "-map", "0:v:0",
            "-threads", "1", "-fps_mode", "passthrough", "-pix_fmt", pixel_format, "-f", "rawvideo", "pipe:1"],
            stdout=subprocess.PIPE)
        pipes.append(child)
        return child.stdout
    try:
        picture = decode(source, "yuv420p")
        masks = decode(matte, "gray")
        encoder = subprocess.Popen(safe + ["-n", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s:v", f"{width}x{height}",
            "-r", rate, "-i", "pipe:0", "-an", "-c:v", "libx264", "-threads:v", "2", "-preset", "veryfast",
            "-crf", "15", "-pix_fmt", "yuv420p", "-video_track_timescale", clock, "-fflags", "+bitexact",
            "-flags:v", "+bitexact", output], stdin=subprocess.PIPE)
        pipes.append(encoder)
        light = np.clip(np.arange(256) - 16, 0, 219)
        # Keep the folds and highlights of the photographed fabric.
        lut = np.rint(16 + 0.08 * light + 0.00165 * light ** 2).astype(np.uint32)
        area = width * height
        active = 0
        for _ in range(count):
            frame = exact(picture, area * 3 // 2)
            alpha = exact(masks, area).reshape(height, width)
            marked = np.count_nonzero(alpha)
            if marked > area * 0.35:
                raise ValueError("Matte covers too much of a frame")
            if not marked:
                encoder.stdin.write(frame.tobytes())
                continue
            active += 1
            luma = frame[:area].reshape(height, width)
            uv_alpha = ((alpha[::2, ::2].astype(np.uint16) + alpha[::2, 1::2]
                         + alpha[1::2, ::2] + alpha[1::2, 1::2] + 2) // 4).astype(np.uint8).ravel()
            encoder.stdin.write(blend(luma, lut[luma], alpha).tobytes())
            for plane in np.split(frame[area:], 2):
                encoder.stdin.write(blend(plane, 128, uv_alpha).tobytes())
        if not active or picture.read(1) or masks.read(1):
            raise ValueError("Matte coverage or frame count differs from the source")
        encoder.stdin.close()
        if any(child.wait() for child in pipes):
            raise ValueError("Media processing failed")
    finally:
        for child in pipes:
            if child.poll() is None:
                child.kill()
                child.wait()


if __name__ == "__main__":
    binary, source, matte, output, width, height, count, rate, clock = sys.argv[1:]
    grade(binary, source, matte, output, int(width), int(height), int(count), rate, clock)
