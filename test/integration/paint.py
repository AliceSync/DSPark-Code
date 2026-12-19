"""Measure simulated space key dispatch to pale glyphs at both ends of 'a + b'.
Only use in a dedicated 1340x840 Xvfb with the test profile's layout and fonts.
"""
import time, subprocess, os
from PIL import ImageGrab

def glyphs():
    strip = ImageGrab.grab(xdisplay=os.environ['DISPLAY'], bbox=(282, 156, 338, 184)).convert('RGB')
    return all(sum(min(strip.getpixel((x,y))) > 90 for x in range(left,left+14)
                   for y in range(28)) >= 15 for left in (0,40))

if glyphs():
    raise RuntimeError('Baseline contains unexpected text')
start = time.monotonic_ns()
subprocess.run(['xdotool','key','--clearmodifiers','space'],check=True)
while (time.monotonic_ns()-start)<4_000_000_000:
    if glyphs():
        print(round((time.monotonic_ns()-start)/1e6,1))
        break
    time.sleep(.008)
else:
    raise RuntimeError('Missing rendered suggestion')
