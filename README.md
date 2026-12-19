# Foglamp

A camera web app that clears fog and brightens night scenes live, on your phone.

**Open it: https://faizdevx.github.io/foglamp/**

![A car in thick fog, before and after](docs/fog.jpg)
![A dark street, before and after](docs/night.jpg)

Everything runs on the phone's graphics chip through WebGL 2. There is no server, and no picture is uploaded.

## Features

- Live fog removal and low-light brightening, with Auto, Fog, Night and Night fog filters
- Photos combined from 8 frames, or 24 frames in the dark, lined up to cancel hand shake
- Video recording (no sound)
- Before/after slider, pinch zoom, phone light, front and back camera
- Overlays: outlines of what the fog was hiding, or depth colours judged from fog thickness
- Open pictures lean in 3D as you move the pointer or the phone, near parts more than far ones. This is off while the camera runs, so it costs live video nothing.
- Works on existing photos too: use Open a photo
- Sliders for fog, brightness, noise, sharpness and colour
- Can be added to the home screen and used offline

## Stand view

For a phone on a stand. The camera fills the screen, the screen stays on, and the camera restarts itself if the stream stops. Tap the picture for controls.

- **Clock**, battery level, and speed while the map is on
- **Music** from a YouTube or YouTube Music link, with previous, pause and next. It sits beside the picture, never over it, because YouTube requires its player to stay visible and at least 200 px wide. A web page can't control the separate YouTube Music app.
- **Google Maps**: search, places, routes and travel times all come from Google. Search near you, tap Show route, then shrink the map to a corner over the camera. It is redrawn from your position as you move. It shows the route but not spoken turns.
- **Start in Google Maps** opens the real app for live turn-by-turn navigation. On Android, press Home and come back to Foglamp, and Google Maps can float over the camera.

If you install the app from Chrome on Android, you can also share a song or a place to it from other apps.

Watch the road, not the screen. The picture is slightly delayed and can miss people and cars, above all in fog.

The map uses Google's embedded map without an API key. Google receives your search and location only when you open the map. If Google ever stops offering keyless maps, switch `mapUrl` in `js/nav.js` to the [Maps Embed API](https://developers.google.com/maps/documentation/embed/get-started), which needs a free key.

The phone light, exposure boost and lens zoom depend on what the browser exposes. Chrome on Android offers the most.

## What it can't do

It brings out detail that is too faint to notice. If fog or darkness hides something completely, there is no signal to recover. Don't use it to drive, cycle or navigate.

## How it works

| Stage | What happens | Based on |
| --- | --- | --- |
| Merge | Hand shake is measured to a fraction of a pixel, then frames are averaged. Pixels that moved are left out. | [Hasinoff 2016](https://hdrplusdata.org/hdrplus.pdf), [Liba 2019](https://arxiv.org/abs/1910.11336) |
| Denoise | Edge-preserving filter, stronger on colour noise | bilateral filter |
| Fog colour | Average of the top 0.1% of the dark channel, smoothed over time to avoid flicker | [He, Sun, Tang 2011](https://people.csail.mit.edu/kaiming/publications/pami10dehaze.pdf) |
| Fog thickness | `t = 1 - 0.95 * dark channel`, refined with a guided filter at low resolution | He 2011, [Fast Guided Filter 2015](https://arxiv.org/abs/1505.00996) |
| Fog removal | `J = (I - A) / max(t, 0.1) + A` | He 2011 |
| Night fog | Fog colour is estimated locally, since street lamps light it unevenly | [Zhang 2017](https://openaccess.thecvf.com/content_cvpr_2017/html/Zhang_Fast_Haze_Removal_CVPR_2017_paper.html) |
| Light map | `max(R, G, B)`, smoothed without crossing edges | [LIME 2017](https://arxiv.org/abs/1605.05034) |
| Brightening | `x + a * x * (1 - x)`, applied 8 times | [Zero-DCE 2020](https://arxiv.org/abs/2001.06826) |

These are adaptations, not reproductions. The main difference: Zero-DCE predicts `a` with a neural network, while here it is computed directly from the light map. That keeps the app small and fast enough for live video.

## Measured

Noise test: a darkened photo with synthetic noise and 6 px of hand shake, compared with the clean original (PSNR, higher is better).

| | dB |
| --- | --- |
| Single frame | 35.9 |
| 24 frames merged | 48.7 |
| 24 frames merged and denoised | 51.0 |

One 1280x720 frame, processed at 960 px wide, takes 12 to 15 ms on an Intel UHD laptop GPU. Everything at full size happens in one pass, the small fog and light maps are spread over three frames, and frame averaging is skipped on clear days. Live view always draws the newest camera frame, and lowers its resolution if a phone can't keep up. Photos are still taken at the camera's full stream size.

To see the speed and camera delay on your own phone, open https://faizdevx.github.io/foglamp/?debug

## Run it yourself

No build step, and nothing to install. Serve the folder and open it on `localhost` (cameras need `localhost` or https):

```
npx serve .
npm test
```

When you publish a change to any script or style, raise the `?v=` number everywhere it appears, and `V` in `sw.js`. Otherwise phones can mix old and new files for a while. `npm test` checks that they match.

## Credits

Sample photos from Wikimedia Commons: [fog](https://commons.wikimedia.org/wiki/File:Heavy_Fog_on_the_Rim_of_the_World_(45050751362).jpg) by San Bernardino National Forest (public domain), [night](https://commons.wikimedia.org/wiki/File:Late_night_wander_(Unsplash_oetjJwfy8D8).jpg) by Tim Goedhart (CC0), [night fog](https://commons.wikimedia.org/wiki/File:Trees_around_Brastad_soccer_arena_in_fog_(10).jpg) by W.carter (CC0). Typeface: [Overpass](https://github.com/RedHatOfficial/Overpass) (SIL Open Font License 1.1).

The 3D lean uses the React component [react-parallax-tilt](https://github.com/mkosir/react-parallax-tilt), running on [Preact](https://preactjs.com) (both MIT). They are bundled in `js/vendor/tilt.js`.

Code is under the MIT License.
