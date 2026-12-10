#!/usr/bin/env python3
"""Build the self-contained WebGPU external-texture probe page.

Run from this directory, after gen.py has written calib.yuv:

    python3 gen.py
    ffmpeg -f rawvideo -pix_fmt yuv420p -s 1280x720 -r 30 -i calib.yuv \
      -c:v libx264 -profile:v high -qp 10 -bf 0 -g 2 \
      -x264-params slices=1:sliced-threads=0 -f h264 calib.h264
    ffmpeg -f lavfi -i testsrc2=size=2992x1648:rate=30 -frames:v 40 \
      -pix_fmt yuv420p -c:v libx264 -profile:v high -crf 30 -bf 0 -g 40 \
      -x264-params slices=1:sliced-threads=0 -f h264 perf.h264
    python3 build.py

Open the resulting webgpu-external-texture-probe.html in Chrome on the client
being measured (file:// is a secure context), click Run, and read the verdict.
`node selftest.js` checks the analysis against synthetic clamped and unclamped
data.
"""
import base64

js = open('probe.js').read().replace(
    "device.lost.then(",
    "device.onuncapturederror = (e) => log('WebGPU error: ' + e.error.message);\n  device.lost.then(")
calib = base64.b64encode(open('calib.h264', 'rb').read()).decode()
perf = base64.b64encode(open('perf.h264', 'rb').read()).decode()
html = f'''<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>WebGPU external-texture probe</title>
<style>body{{font:14px system-ui;margin:1.5em;max-width:70em}}pre{{background:#f4f4f4;padding:.8em;white-space:pre-wrap;font-size:12px}}textarea{{width:100%;height:14em;font:11px monospace}}button{{font-size:15px;padding:.4em 1em}}</style></head>
<body><h2>WebGPU external-texture probe (AVC444 without copyTo)</h2>
<p>Decodes two embedded H.264 streams. Checks whether <code>importExternalTexture()</code> + <code>textureLoad()</code> keeps the exact Y/U/V codes, then times import + a combine-shaped pass against <code>copyTo()</code>. Takes about 20&ndash;60 seconds.</p>
<button id="go" onclick="run()">Run</button> <button onclick="navigator.clipboard.writeText(document.getElementById('out').value)">Copy JSON</button>
<pre id="log"></pre><textarea id="out" readonly placeholder="JSON report appears here"></textarea>
<script>const CALIB_B64="{calib}";const PERF_B64="{perf}";</script>
<script>{js}</script></body></html>'''
open('webgpu-external-texture-probe.html', 'w').write(html)
