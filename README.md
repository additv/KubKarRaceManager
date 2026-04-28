# KubKar Race Control

Browser-based MVP for managing a four-lane Kub Kar or pinewood derby event.

## What it does

- Register racers one at a time or import them in bulk.
- Generate a points-based preliminary stage where every car runs four heats, once in each lane.
- Automatically cut to a top-8 final with another four heats per finalist.
- Show current heat, stage standings, qualification cutoff, and full schedule.
- Record finish order manually (including `DNF`) or via webcam-assisted finish-line detection.
- Open a projector-friendly spectator screen that shows live standings, current/up-next heats, and the latest finish replay.
- Undo the last change or clear a heat result for a rerun.
- Save the event in browser local storage so a page refresh does not wipe the bracket.

## How to run

Camera access works best from `http://localhost`, not from a raw `file://` page.

Install dependencies once:

```bash
npm install
```

Start the Vite dev server with hot reload:

```bash
npm run dev
```

Vite will print the local URL, typically:

```text
http://localhost:5173
```

Operator view:

- [http://localhost:5173](http://localhost:5173)

Spectator view:

- [http://localhost:5173/spectator.html](http://localhost:5173/spectator.html)

The operator screen also includes an `Open Spectator Screen` button.

The spectator screen now runs in two presenter-controlled states:

- Live state: unblurred track camera in the background, current racers on the left, standings on the right, and the next racers below.
- Result state: looping finish replay in the background, the finished heat on the left, standings on the right with place badges for the racers who just finished, and the next racers below.

Use `Move To Next Heat` in the control UI to bring the spectator screen back from the result state to the live state.

If you want the spectator screen to reuse the same live camera feed as the operator view, open it from the main UI with `Open Spectator Screen`. Browsers often block the same camera from being opened independently in two tabs.

## GitHub Pages

This repo now includes a GitHub Pages workflow and builds with relative asset paths, so it can be hosted from a repository subpath such as `https://<owner>.github.io/<repo>/`.

To publish it:

1. Push the repository to GitHub.
2. In GitHub, open `Settings` -> `Pages`.
3. Set the source to `GitHub Actions`.
4. Push to `main` or run the `Deploy GitHub Pages` workflow manually.

Once deployed, the operator view is the site root and the spectator view is available at `spectator.html` under the same Pages URL.

Because GitHub Pages is served over HTTPS, browser camera access can work there as long as the site has permission to use the camera.

## Tournament format

This app now targets the format below:

- Preliminary: every racer gets four heats and uses each lane exactly once.
- Scoring per heat: 1st = 4, 2nd = 3, 3rd = 2, 4th = 1, DNF = 0.
- Final: top 8 on preliminary points advance and race another four heats, again one lane each.
- Winner: highest point total in the final.

Current assumptions:

- At least 8 racers are required so a top-8 final makes sense.
- If the racer count is not divisible by 4, some preliminary heats will run with open lanes so every racer still gets four heats and one run in each lane.
- Ties are broken by more 1st-place finishes, then more 2nd-place finishes, then more 3rd-place finishes, then fewer DNFs, then fewer 4th-place finishes, then original stage seed order.

## Webcam detection notes

The webcam flow is a practical prototype, not a production photo-finish system.

- Aim the camera at the finish line so all four lanes are visible in frame.
- Adjust the finish-line band so it sits where the cars cross the line.
- Increase `Track gap` if lane dividers or spacing between lanes should be ignored by motion detection.
- Enable `Reverse lane order` if your camera view has lane 4 on the left and lane 1 on the right.
- Tune the motion threshold until idle lanes stay quiet and a passing car spikes.
- Auto-record can be turned off if you want the camera to suggest a full finish order but keep operator confirmation manual.
- If a car does not cross the line, mark that lane as `DNF` before recording the heat.
- If the camera misses a lane, the detected places stay selected so you can manually mark the remaining finishers or DNFs before recording the heat.
- If the camera gets the recorded order wrong, use `Undo Last Change` or rerun the heat.
- Replay clips are captured from the active webcam stream for the current heat and the spectator screen loops only the finish window: about one second before the first detected finish to about three seconds after the last detected finish. Each loop plays once at normal speed and then once in slow motion. If the camera is off, the spectator view will still update standings but no recap video will be available for that heat.
