# Move a complete project with CuePack

Use **Project → Export Project (.CuePack)** in the toolbar, or the same option in **File**. Choose a filename and CueTwin bundles the current edit into one `.CuePack` file, including changes that have not been saved yet.

The bundle includes every imported video, audio file and image in the media bin, all timelines and sections, preview media, and adjacent narration-script and cursor-data files. Unused bin assets are included too. Timeline settings, edits, media-bin folders and per-clip Audio Scripts are preserved.

Copy the `.CuePack` to the other computer. In an updated CueTwin installation, choose **Project → Import Project (.CuePack)**, select the bundle, then choose its destination folder. CueTwin creates a new project folder, extracts and verifies the files, relinks the media to that computer and opens the project in a tab.

Files already inside the original project keep their relative folder hierarchy. Referenced files outside it are placed under `_external`, retaining their drive/root and folder hierarchy. Existing destination projects are preserved; repeated imports use a numbered project folder. The source project is not changed.

Clicking Export or Import immediately shows a transfer notice in the top-right tray. You can export another project while a CuePack is still being written: each click opens its own Save dialog and captures the project selected at that moment. Each transfer has its own filename, percentage, cancel button, and completion notice, including while switching project tabs. Simultaneous exports must use different output filenames. Missing source media or unfinished recordings show a persistent error; finish recording and saving before bundling a project. A missing preview cache is replaced with its original media reference. Damaged or incomplete bundles are rejected before a project is opened.

CuePack contains project assets, not computer-wide settings, API keys, voice-training models, installed fonts or the CueTwin application. Generated narration audio and its exact script metadata are included. Media already encoded as video/audio is stored without recompression, so a bundle can be roughly as large as its source files. Large files are streamed to disk rather than held in memory.

CueTwin checks the destination drive's free space before writing a bundle or unpacking its media. If it is too small, the error shows the required and available space; choose a larger drive. Missing files are listed together, including unused bin assets, so they can be relinked before retrying.
