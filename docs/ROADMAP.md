# CueTwin roadmap: missing and partial features

Features people commonly expect from a video editor that CueTwin does not have, or only partly has. Ordered by priority. This is a list of gaps, not a schedule. See [FEATURES.md](FEATURES.md) for what works today.

## High priority

| Feature | Status | Current state | Why it matters |
| --- | --- | --- | --- |
| Colour correction | Missing | Only fixed filter presets with a strength slider; no exposure, contrast, saturation or white balance controls | Basic correction is needed for almost any camera footage |
| Subtitle import (SRT/VTT) | Partial | Captions can be generated and saved, not imported | Existing transcripts and translations cannot be used |
| Caption languages | Partial | Automatic captions transcribe in English | Excludes most non-English creators |
| Chroma key | Missing | No green or blue screen removal | Standard for presenter, gaming and composite videos |
| macOS and Linux | Partial | Windows is the supported target; only an unsigned macOS preview packaging script exists, and there is no Linux package | Limits who can use and contribute to the app |
| Export range (in/out) | Missing | Export renders the whole open timeline | Needed for test renders and short clips from long edits |
| Editing proxies | Partial | Preview copies and a preview cache exist; no user-controlled proxy workflow | Smooth editing of 4K and high frame rate footage |
| Markers | Missing | No timeline or clip markers | Essential for planning, beat matching and review |
| Font selection | Missing | Text uses the fonts built into each look; no font picker or font import | Brand consistency |
| Speed ramps | Missing | Speed is constant per clip | Common in action, sports and short-form edits |

## Medium priority

| Feature | Status | Current state | Why it matters |
| --- | --- | --- | --- |
| Reverse playback | Missing | Speed must be positive | A basic creative effect |
| LUTs | Missing | No `.cube` import | Camera log footage and consistent looks |
| Scopes | Missing | No histogram, waveform or vectorscope | Judging exposure and colour accurately |
| Keyframes for effects and masks | Partial | Keyframes cover transform, opacity, crop and volume only | Animated blur, masks and grades |
| Mask tools | Partial | Rectangle and circle only, one per clip; no freeform path or tracking | Censoring and isolating subjects |
| Motion tracking | Missing | No object or face tracking | Attaching text or blur to moving subjects |
| Stabilisation | Missing | No shake reduction | Handheld footage |
| Audio EQ, compression and effects | Missing | No user EQ, compressor or reverb on clips | Cleaning up and shaping speech and music |
| General noise reduction | Partial | "Improve voice" targets voice takes and needs the local voice runtime | Noisy camera and screen audio |
| Audio pan and mixer | Missing | No pan control, track faders or live level meters | Mixing multi-source audio |
| Blend modes | Missing | No per-clip blend mode | Overlays such as light leaks and textures |
| Adjustment layers | Missing | Effects apply clip by clip | Grading a whole section at once |
| Multicam editing | Missing | No angle sync and switching | Interviews, podcasts and events |
| Audio-only export | Partial | Voice takes can be saved as MP3; the timeline cannot be exported as audio | Podcasts and reuse of the mix |
| Still frame export | Missing | Freeze frame stays inside the timeline | Thumbnails |
| Text-based editing | Missing | Transcripts cannot be edited to cut the video | Fast editing of talking-head footage |

## Lower priority

| Feature | Status | Current state | Why it matters |
| --- | --- | --- | --- |
| Professional trim tools | Partial | Edge trim, split and ripple delete; no roll, slip or slide tools | Precise editing |
| Source monitor and three-point editing | Missing | Media is placed on the timeline, then trimmed | Efficient work with long sources |
| J/K/L shuttle | Missing | Space and frame stepping only | Expected by experienced editors |
| Shapes and drawing tools | Missing | No arrows, boxes or freehand annotation | Tutorials and explainers |
| Webcam capture | Missing | Screen, window and microphone only | Picture-in-picture presentations |
| Region screen capture | Missing | Whole display or window only | Recording part of a screen |
| GIF and image-sequence export | Missing | Video containers only | Short loops and pipelines with other tools |
| 10-bit and HDR | Partial | Delivery is 8-bit BT.709 except 10-bit ProRes; no HDR workflow | Modern camera footage and displays |
| More import formats | Partial | File dialog covers common formats only (for example no AVI or FLAC) | Older and high-quality sources |
| Timeline interchange (EDL, XML, OTIO) | Missing | Only CueTwin project files and bundles | Moving edits to other tools |
| Auto reframe | Missing | Changing aspect ratio does not follow the subject | Making vertical versions |
| Background removal | Missing | No subject segmentation | Compositing without a green screen |
| Stock media and sound library | Missing | Users supply their own media (music can be generated) | Speed for beginners |
| Direct publishing | Missing | Export to file, then upload manually | Convenience |
| Interface translation | Missing | English interface only | Accessibility |
