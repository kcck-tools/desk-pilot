# Notices and third-party licenses

desk-pilot is licensed under the MIT License (see `LICENSE`, © 2026 huzhao20060130-create).

This project builds on the following third-party work. Their authors are listed
separately and are not affiliated with desk-pilot.

## win-pilot

- Project: win-pilot — https://github.com/JeremyWangCY/win-pilot
- Author: JeremyWangCY
- Used version: 0.7.2 (npm dependency)
- License: MIT (full text in `LICENSES/win-pilot.LICENSE.txt`)
- Usage: desktop automation runtime, loaded as a library by `src/engine.js`.

## copylee711/dsh-computer-use helper

- Project: dsh-computer-use — https://github.com/copylee711/dsh-computer-use
- Upstream snapshot: `helper/Uia.cs` at commit
  `8a6b0afa3f873555bfb0cd6a74cd17f0472ea09b` (2026-12-05); other helper C# files
  from `main` the same day.
- License: MIT (full text in `helper/LICENSE-copylee.txt`)
- Usage: hidden-desktop helper and background UIA actions. Local patches are in
  `helper/Uia.patch` and `helper/Desktop.patch`; the prebuilt binary is
  `helper/desk-pilot-helper.exe` (SHA-256
  `ae1d5df8cf484beb345158aa407e638d56faa0c114e3d35f439d97242330548a`).
  `helper/README.md` documents the upstream source and reproducible build.

## Other acknowledgements

- The skill entry (`skills/desk-pilot/`) was distilled from a local workflow
  using win-pilot and browser automation; it is provided as-is under this
  project's MIT license.
