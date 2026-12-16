# tools.g3rry.com

Photo tools that run entirely in the browser. A photograph is read with the File API, processed in the tab, and never
uploaded: the site has no server that could receive one, and the page's Content-Security-Policy (`connect-src 'self'`)
makes the browser refuse to send data anywhere else.

在浏览器里处理你自己的照片的一组工具。照片只在标签页里处理，不上传；站点没有接收照片的服务器，页面的内容安全策略
（`connect-src 'self'`）让浏览器拒绝把数据发往别处。界面有中文和英文。

| | Tool | What it answers |
| --- | --- | --- |
| F | Check-up 照片体检 | What does this file give away (location, time, serial numbers, an embedded thumbnail)? Download a copy with all of it removed, without recompressing the picture. |
| A | Aperture 换个光圈 | How would this picture look at another f-number or on another sensor size? |
| B | Measure 照片量距 | How far is that, how tall is this? Readings come with a range, from a few anchors you mark. |
| C | Time 时间核对 | Is the time this file claims consistent with the sun or the shadows in it? How far off was the camera's clock? Correct a whole batch. |

Files: JPEG, PNG and WebP, and whatever else the browser decodes (AVIF; HEIC in Safari). The check-up also reads the
metadata of HEIC, AVIF, Canon CR3 and DNG. A camera raw file opens through the JPEG preview the camera stored in it
(1620 × 1080 in a Canon CR3), so all four tools work on it at that size; when a file has no such preview and the
browser cannot decode it, the check-up still lists what the file carries. For photographs from Canon cameras the
aperture tool starts its focus point where the camera recorded focusing (the in-focus AF points), and for files that
record a subject area (phones) at that subject.

The depth in A and B comes from [Depth Anything V2 Small](https://huggingface.co/onnx-community/depth-anything-v2-small)
(Apache-2.0), run by transformers.js on WebGPU, or on WebAssembly where WebGPU is missing. The fitting code was
extracted from the depth pipeline of the Phantom lab on [g3rry.com](https://g3rry.com/phantom/).

## Layout

```
core/      pure functions, shared by the browser and Node: no DOM, no files, no image library
  fit.js       relative depth -> metric depth: robust affine fit, monotone 12-knot curve, edge-aware correction, edge snapping
  scene.js     a scene model (anchors, ground plane) -> the samples the fit consumes
  codec.js     the 12-bit log-depth file format
  measure.js   the measuring tool: anchors from marks, two estimates joined by how far each can be trusted, a range per reading
  optics.js    thin-lens blur in 35 mm-equivalent terms
  zero.js      where infinity lies in the network's relative depth, from the angles between flat surfaces
  exif.js      read metadata (JPEG, PNG, WebP); clean it out losslessly; shift EXIF dates in place
  sun.js       NOAA solar position; times at a given altitude
  shadow.js    the sun's altitude from the sun itself or from a shadow, with uncertainty
  zone.js, files.js, camera.js, lidar.js
src/       the page: vanilla ES modules, no framework, no bundler; store.js keeps the large files piece by piece,
          plans.js picks how the network runs on this device
cli/       Node shell around the core: the golden set, gates, model comparison
scripts/   build, local preview, release check
test/      unit tests (node --test)
```

## Commands

```
npm install
npm run dev        # build + serve http://127.0.0.1:4173/ and rebuild on change
npm test           # unit tests
npm run build      # dist/ (fetches the model weights once, verified by SHA-256)
npm run check      # verifies the build: policy, references, pinned weights
```

The build takes the inference runtime from `node_modules` and the weights from `.models/` (or from Hugging Face at a
pinned revision when absent). Nothing but this repository's own files and those two are published.

The weights and the WebAssembly runtime (73 MB on the GPU path) are published only as 4 MiB pieces under
`blobs/<sha256>/`, and the page keeps each piece in Cache Storage as soon as it arrives (`src/store.js`). A reload
mid-download continues from the pieces already kept; after a complete download nothing is fetched again; if the browser
refuses to keep them, the page says so. Before, both files were fetched whole and saved only once complete, and on a
phone a reload after the full download fetched them again. Why is not established: desktop Chromium and WebKit saved
them the moment the download ended. One measured candidate: the host compresses on the fly, so `Content-Length` can be
the compressed size (45.8 MB for the 49.6 MB weights); transformers.js sizes its buffer from it and copies the whole
buffer on every chunk past it, which over the live connection under Node came to 321 copies and 14.6 GB of allocation
before the save (in those two browsers it did not arise: large chunks, or the decoded length). Pieces are saved on
arrival and read at their exact size, whatever the cause. They are separate files rather than HTTP ranges because the
same host answers a range request with a slice of the compressed stream. `npm run dev` compresses the same way, logs
which pieces are fetched, and with `SLOW=<bytes per second>` sends them slowly enough to interrupt.

On iOS the download then held, but Safari closed the page while the network was starting, reloaded it, and after a
few times showed "A problem repeatedly occurred": iOS ends a page that uses too much memory (about 1.5 GB, less on
older iPhones), with no error the page can see. Peak memory of WebKit's web process (Playwright's WebKit on Windows,
the engine of every iOS browser, measured from start to a running session): empty page 76 MB, compiling the
WebAssembly runtime 264 MB (the larger one the GPU path needs: 393 MB), the processor with fp16 weights 760-875 MB, with
the 8-bit weights 610 MB; ONNX Runtime's memory options (arena, memory pattern, prepacking, graph optimisation) moved
none of these beyond run-to-run noise. So (`src/plans.js`): on iOS the network starts on the processor; while it
starts, the page keeps a note of the plan in localStorage, which a normal leave or reload removes and a crash leaves
behind (it survived the web process being killed 10 ms after the write); a plan that closed the page is not tried
again on that device for a month, the next lighter one is, and when none is left the page says so instead of closing
again. Photographs larger than 4096 px are kept at 4096 (a 48-megapixel one is 190 MB decoded); a clean copy that has
to be re-encoded decodes the original again at full size.

## What was measured

These need the photographs of g3rry.com checked out next to this repository (`../g3rry.com`, or wherever `G3RRY_SITE` points);
the photographs themselves are not part of this repository.

- `npm run golden` — the 18 photographs of the Phantom lab, developed again by the extracted core, are **byte-identical**
  to the depth files the site ships. Any change to `core/fit.js` must keep this.
- `node cli/models.mjs` — half-precision weights against full precision on the same 18: relative depth correlates at
  1.00000 (lowest 0.99997), metric depth after the fit differs by a median 0.08% (worst photograph 0.36%). The 8-bit
  quantised weights differ by a median 1.1% (worst photograph 10.7%; 50% at the smaller input), so they are used only
  where the full weights do not fit in memory, and the page says so.
  In Chrome on the development machine, at 518 px: WebGPU fp16 about 0.09 s, WebAssembly fp16 1.8 s, WebAssembly q8 1.3 s.
- `node cli/gate-time.mjs` — from the sun in one photograph (its centre found automatically, the horizon from the scene
  model) the time tool finds 20:18:15 where the site's hand analysis says 20:17, and a camera clock 51.5 minutes behind
  where the notes say 50.
- `node cli/bench-measure.mjs` — the measuring tool against laser ground truth it was not built on: the
  [DIODE](https://diode-dataset.org) validation scans (MIT licence; unpack `val.tar.gz` under `.cache/diode`). Anchors
  are placed where a person could tap, each with the true distance spoiled by 5%, and the tool is read at 1,500 random
  spots on surfaces per image (depth edges and twigs against the sky are left out: there the scanner's "truth" is wider
  than the thing in the photograph). A reading is *firm* when the tool shows a figure, which it does when its range is
  within ×/÷ 1.6. Outdoors, 75 images, with 2 / 3 / 4 anchors: firm on 89 / 94 / 94% of readings, median error
  5.5 / 4.7 / 4.5% (80th percentile 12 / 10 / 9%), the truth inside the reported range 88 / 90 / 92% of the time.
  Indoors, 41 images, 3 anchors: firm 98%, error 4.6%, range holding 91%. It weakens with distance: at 40–100 m (3 anchors)
  the median error is 7% and the range holds 80% of the time; past 100 m no figure is given, only a range, and the
  estimate inside it is typically 70% off.
  The constants of the range (`CURVE`, `CARRY` in `core/measure.js`) were fitted on half of the outdoor images; the
  other half gives the same figures, and the indoor scans were never used for fitting.
- `node cli/gate-measure.mjs` — the five photographs of the Phantom lab that a LiDAR survey covers (distances of
  40 m to 3 km), measured with at most four anchors and never the survey; none of the constants above was chosen on
  them. Bar: per photograph, median error of firm readings at most 20% and the range holding for 80%.
  Met on three (firm share / median error / range holding): p12 38% / 4.5% / 92%, p17 48% / 8.6% / 93%,
  p18 100% / 5.2% / 88%. p16 gives a figure on 7% of cells, 5.9% off, but its range holds for 76%.
  **p07 fails**: a night street where the depth network puts buildings 126 m away at the relative depth of ground 26 m
  away; the tool gives a figure on 30% of cells and is 78% off. Nothing the anchors say can reveal that, and DIODE shows
  no general trend to correct for, so it is left as it is: at night, and for things many times farther than the
  farthest anchor, do not trust a figure.
- `node cli/bench-oracle.mjs`, `node cli/diag-measure.mjs` — how much a depth network could give with a perfect
  calibration (best two-parameter fit, best monotone curve), by distance. Used to compare candidate networks
  (`cli/run-model.mjs`): on DIODE outdoor the shipped Depth Anything V2 Small is within 6–7% up to 40 m, 20% at
  40–100 m and 63% beyond; MoGe-2 ViT-S is better from 5 m outward (3.5–4% up to 40 m, 14% at 40–100 m), and no
  small model is better on the kilometre-range photographs. Inside the tool, with three anchors, that advantage nearly
  vanishes (median error 4.7% with either; only at 40–100 m 4.3% against 7.0%), for three times the download, so the
  network was not changed.
- `node cli/bench-zero.mjs` — where the blur renderer puts infinity in the network's map (`core/zero.js`), against
  DIODE's laser truth. The renderer used to take the farthest thing in the frame as infinitely far, which drew the
  blur a median 3.9 times too strong indoors (focus at the median depth; 90th percentile 7.3 times) and 1.4 times
  outdoors. Now the zero is the one under which the scene's flat surfaces meet at right angles at the photograph's
  focal length, with a prior from DIODE when the scene has too few of them: indoors (41 images) the median factor is
  1.30 and 61% of images are within ×/÷ 1.5 (before: 12%); outdoors (69) 0.99 and 68% (before: 55%). Indoors the
  estimate still falls short of the truth more often than not: in those scans the network's own planes meet at right
  angles closer to the old zero.
- `node cli/gate-aperture.mjs` — the aperture tool against real pairs: seven scenes of the RealBokeh dataset
  (CC BY-NC-SA, used locally, not redistributed) photographed at f/11 and f/2.8 from a tripod, with the recorded focus
  distance typed in. The f/11 frame goes through the page's own renderer and is compared with the real f/2.8 frame,
  block by block, as the blur that best turns one into the other. Where the lens blurred, the simulation's blur is
  1.0 to 1.2 times the lens's in five scenes (before the zero above: 1.0 to 1.5) and 1.75 times in one whose recorded
  focus distance is in doubt (before: 2.4). One scene fails outright: the focus is on a twig the depth map does not
  see, so everything is blurred.
  A handheld f/11 and f/2.8 pair from an EOS R5 at 24 mm (a museum wall, manual focus, focus distance about 5.8 m from
  the floor line): where the real f/2.8 frame kept its detail, the simulation lost more than one stop of it in 17% of
  blocks (before: 36%), and on the near floor it blurs about one stop more than the lens (before: five, at the tool's
  limit). With the focus distance left at the tool's guess (1.4 m at 24 mm) the near floor is still far too blurred:
  the focus distance is the input that matters most, and the tool can only guess it.

Not measured: anything on a phone; Firefox and Safari.

## Working values that are not measurements

The measuring tool offers sizes most people can name. They are shown in the interface and can be changed, and a
distance read from one of them is off by as much as the size is.
- Door height 2.0 m: between the common standards (1981 mm and 2040 mm in the UK, 2032 mm in the US).
- Adult height 1.7 m: near a typical man. Women are about 12 cm shorter in every country, and country averages span
  about 160–183 cm for men and 149–168 cm for women
  ([NCD-RisC, eLife 2016](https://pmc.ncbi.nlm.nih.gov/articles/PMC4961475)). For a woman of average height, change it
  to 1.6 m or the distance comes out 6–7% too far.
- Car length 4.5 m: new cars sold in the EU averaged 4.09 m in 2000 and grow 1.2 cm a year
  ([T&E, 2026](https://www.transportenvironment.org/articles/ever-bigger-car-size-at-a-crossroads)), so about 4.4 m now;
  American cars run longer. Car height 1.5 m is a saloon's; no published average was found, and SUVs are taller.
- Storey height 3 m: a dwelling's. The CTBUH height calculator assumes 3.1 m floor to floor for residential buildings
  and hotels and 3.9 m for offices.
- Lens heights 1.6 m at eye level, 1.3 m at the chest: standing eye height has a median of 1.64 m for men and 1.52 m
  for women in the US Army's ANSUR II survey
  ([summary tables](https://www.ergocenter.ncsu.edu/wp-content/uploads/sites/18/2017/09/Anthropometric-Summary-Data-Tables.pdf)).
  A ground plane's distances scale with the lens height, so 10 cm off is 6% off.

## Licence

The code in this repository is under the MIT licence (see `LICENSE`). Third-party components keep their own:
see `static/licenses.txt`.
