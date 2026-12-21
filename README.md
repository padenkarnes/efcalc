# EF Calc: Phase 1 web app

A personal, educational Home Screen web app. You film the TEE monitor and get **biplane Simpson's EF** (ME 4C + ME 2C) and **TG SAX fractional area change**, from borders you trace yourself. All processing happens on the phone. Nothing is uploaded, and only numbers are kept (in the phone's browser storage). **Not for clinical decisions.**

## Using it

1. **Pick the view** tab: ME 4C, ME 2C or TG SAX. Each view takes its own clip.
2. **Get video in.**
   - **Import clip (recommended):** freeze the TEE and replay the cine loop. In the iPhone Camera app, set 60 fps, then long-press the image to lock exposure and focus (AE/AF Lock). Fill the frame without zooming, film 3–5 seconds, then use *Import clip*. The app reads up to the first 6 seconds.
   - **Record live (camera):** records 4 seconds inside the app. It's quicker, but Safari gives little exposure control. The app lists what your phone allows.
   - **Demo clip:** a synthetic heart with a known answer (EF 57.6%, FAC 59.3%), for practice and checking.
3. **Straighten.** Drag the 4 green corners onto the corners of the ultrasound image (or the monitor), then *Straighten*. *Use whole frame* skips this step.
4. **Pick frames.** Right after straightening, the app finds the ED and ES frames by itself (no trace or box needed) and jumps to ED. The two chips under the slider read, for example, "ED · frame 61 (auto)" and "ES · frame 85 (auto)": tap a chip to jump to that frame. If the clip is too flat or noisy it says so and picks nothing. Use *‹ Back 1 frame*, *▶ Play* and *Forward 1 frame ›*, the slider, or tap the timeline. As soon as the frame on screen is neither ED nor ES, a row appears: "Frame 63: *Use as ED* / *Use as ES*" (Lang 2015: ED = first frame after mitral closure or largest LV; ES = frame after aortic closure or smallest LV). With no automatic pick, step to each frame and use those buttons. *More tools → Suggest ED/ES* follows an existing trace through the beat to suggest frames; with no trace it proposes frames from a box you drag over the LV (make the box reach past the inner wall edges).
5. **Trace.**
   - **ME views:** tap one mitral annulus hinge, then the other hinge, then the apex. The app draws a full LV outline through those 3 points with about 15 dots and snaps them onto the endocardial edge (no AI; green = looks good, amber = check every dot, red = plain outline to drag). Drag the dots onto the endocardium (trabeculae inside the cavity), or drag anywhere on the line to add a dot and stretch the border. The app closes the contour with a straight annular line, draws the long axis and the 20 discs, and uses the **longer** of the 4C and 2C lengths (Lang 2015). Or **draw it**: with no dots placed yet, draw the border with one finger in one open line, hinge → apex → other hinge (either direction). The line turns solid once lifting will make it an outline; it becomes 15 dots, snapped to the nearby border unless *Snap my drawing* is off. A shorter or straighter slide still just places one dot where you lift. **Fix a wall in one swoop:** with an outline on screen, run your finger along where one wall should be (hinge to apex, apex to hinge, or just a stretch of it, at least a third of the wall). The stroke turns solid green, and on lift that wall's dots move onto it exactly as drawn (never snapped); the hinges, the apex and the other wall stay put. Going round the apex in one stroke redraws both walls. Pulling a dot or the line sideways still drags just that dot.
   - **TG SAX:** tap once in the middle of the LV cavity and the app snaps an outline to the endocardium (no AI; papillary muscles stay inside). Drag dots or the line to adjust. If it can't find the border, it says so and you tap dots around the endocardium by hand; Clear lets you try the snap again.
   - **The second phase is proposed for you.** Trace one phase (usually ED) and tap *Done*. The app follows your outline through the beat, picks the other phase's frame (unless you set it yourself) and goes straight to tracing it with an outline **already drawn**, labelled "Proposed: border found" (green) or "Proposed: check every dot" (amber). Check it, drag any dot that is off, then *Done*. *Undo* removes the proposal (then tap or trace as usual); *Clear* starts that trace again. If the app can't find the border on that frame it draws nothing, says so, and you trace it yourself. Tracing ES first works the same way (it proposes ED). If you move a proposed phase's frame with *Use as ED / ES* before changing its outline, the outline is redrawn on the new frame. Proposed outlines are marked as such in training samples (`autoProposed`) and in the saved log.
   - **Zoom:** pinch on the image to zoom it (the rest of the app stays still); drag with one finger to pan when you're not tracing; *Reset zoom* returns to the full view. A magnifier appears only while you place or drag a dot (or a corner). *Undo* steps back through your edits; *Clear* starts the trace again.
6. **Results.** Enter your own visual estimate first, then *Reveal*. Biplane EF needs both ME views. The EF category uses the Lang 2015 sex-specific bands, so set *Sex* at the top. FAC is shown as a number only; there are no guideline LV FAC bands.
7. **Save this beat**, then repeat for more beats: 3 in sinus rhythm, at least 5 in AF. *This case* shows the mean and SD. *New case* starts a fresh average and clears every view's clip and traces, ready to record or import the next patient (tap twice if anything is traced). *Retake* (beside the instructions) replaces only the current view's clip and traces; the other views stay.

**Volumes:** *More tools → Calibrate depth* means tapping two depth-scale marks a known distance apart. Volumes (mL) appear once both ME views are calibrated. EF itself doesn't need calibration, but uncalibrated biplane EF assumes both clips were filmed at the same zoom and depth.

**Test loops to film** (synthetic hearts with a known answer, made to be shown full screen on a computer and filmed like a TEE monitor; links are also on the tests page):
- `tests/me_live_loop.html`: ME 4C and ME 2C of one synthetic patient. Pick the view (or press 4 / 2), pick Random EF (blind) or a level, film both views with *Record live* or the Camera app, trace ED and ES in each, then *Show answer*: true biplane EF, single-plane 4C and 2C EF, EDV/ESV (mL use the 1 cm depth marks) and LV lengths. Switching view keeps the same patient; *New loop* makes a new one. The truth is the app's own method of disks applied to the exact drawn borders. ED = R-wave peak, ES = end of the T wave. Keys: H hides the controls, O shows the true border, Space pauses.
- `tests/tg_live_loop.html`: TG mid SAX with a known FAC, the same controls.

**Save training sample** (under *More tools*, for Phase 2): this saves the view you're on as a zip, for training a border model later. The zip holds the straightened ED and ES frames (plus 2 frames either side), your dots, the frame numbers and the snap result. It's saved only where you choose on the phone; nothing is uploaded. On the iPhone:
1. Trace ED and ES in a view and tap *Done*.
2. Pick *Source* (Patient, Simulator and so on). The demo clip is labelled automatically.
3. Tap *Save training sample*. In the share sheet, choose *Save to Files* and pick a folder, for example an "EF Calc samples" folder *On My iPhone*.
4. If the button changes to *Tap again to save zip*, tap it once more. Safari sometimes needs a second tap before it opens the share sheet.

Each sample is about 1 MB. All saves stay in one case until you tap *New case*. The format is described in `ml/LABEL_FORMAT.md`.

**Capture stats** (under *More tools*) show the distinct frames per second, frames the phone skipped, sharpness and glare. Below about 25 distinct fps, ED/ES timing gets coarse.

## Putting it on your iPhone (free, GitHub Pages)

1. On github.com, create a new repository (e.g., `efcalc`). It must be **Public** for free Pages hosting. The code contains no patient data.
2. Click *uploading an existing file* and drag in **everything inside this `app` folder** (index.html, manifest.webmanifest, sw.js, and the css, js, icons and tests folders). Commit.
3. Go to *Settings → Pages → Build and deployment*, choose *Deploy from a branch*, then *main* / *(root)*, and save. After a minute the site is live at `https://YOUR-USERNAME.github.io/efcalc/`.
4. On the iPhone, open that address in **Safari**, tap *Share → Add to Home Screen*. It then opens full screen and works offline.

To update: upload the changed files again; the phone gets them the next time it opens online.

## For development

- Publish: `powershell -NoProfile -ExecutionPolicy Bypass -File tools/publish.ps1 -Message "What changed"`. It copies only `app/` into a local clone of the site repository and pushes it; the site updates in about a minute. Bump `CACHE` in `sw.js` with each app change so phones fetch the new files.

- Run locally: `powershell -NoProfile -ExecutionPolicy Bypass -File tools/serve.ps1`, then open http://localhost:8765/.
- Math tests: http://localhost:8765/tests/ (18 checks: disc volumes against an exact ellipsoid, the longer-L rule, calibration scaling, the demo truth, Lang EF bands, homography).
- Files: `js/geometry.js` (all measurement math), `js/warp.js` (straightening), `js/capture.js` (video frames), `js/mp4times.js` (frame times from an imported MP4/MOV), `js/quality.js` (stats, ED/ES suggestion), `js/synth.js` (demo clips), `js/main.js` (UI).
