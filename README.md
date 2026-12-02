<div align="center">

# ASL Glove: Sign Language to Speech

**A pair of sensor gloves that turn hand signs into spoken sentences, live, with a 3D view of both hands.**

![ESP32](https://img.shields.io/badge/ESP32-Arduino-E7352C?logo=espressif&logoColor=white)
![PlatformIO](https://img.shields.io/badge/PlatformIO-firmware-F5822A?logo=platformio&logoColor=white)
![Three.js](https://img.shields.io/badge/Three.js-3D%20hands-000000?logo=threedotjs&logoColor=white)
![Python](https://img.shields.io/badge/Python-USB%20bridge-3776AB?logo=python&logoColor=white)
![Web Speech](https://img.shields.io/badge/Web%20Speech-voice%20output-6E40C9)

<img src="docs/dashboard.jpg" alt="Glove Translator dashboard showing two 3D hands and the translated sign I love you" width="80%">

</div>

Each glove has five flex sensors (one per finger) and a motion sensor on an ESP32. Plug both gloves into a laptop
over USB, open the dashboard, and sign: the page reads every finger as **bent or straight**, mirrors your hands in
3D, and **speaks the translation out loud**.

- **One glove:** 32 hand shapes, each a word ("Hello", "Thank you", "I love you", …). Waving says "Bye".
- **Two gloves:** 32 × 32 = **1,024 sentences**. The left hand picks the sentence, the right hand picks who you
  say it to: *"Thank you for coming, respected judges."*
- **Teach your own signs** in the browser (finger bends + hand motion), no coding needed.

<div align="center">
<img src="docs/hand-shapes.png" alt="Six example hand shapes: Hello, Yes, I love you, Call me, Peace, OK" width="90%">
<br><sub>Shape codes read thumb → pinky; 1 = straight, 0 = bent. Full picture guide: <a href="Sign_Guide.docx">Sign_Guide.docx</a></sub>
</div>

## Contents

- [How it works](#how-it-works)
- [Hardware](#hardware)
- [Quick start](#quick-start)
- [Using the dashboard](#using-the-dashboard)
- [What the signs say](#what-the-signs-say)
- [Tuning a glove](#tuning-a-glove)
- [Project structure](#project-structure)
- [Credits](#credits)

## How it works

```mermaid
flowchart LR
  subgraph Gloves
    L[Left glove<br/>ESP32 + 5 flex + MPU6500]
    R[Right glove<br/>ESP32 + 5 flex + MPU6500]
  end
  L -- USB serial, JSON 20×/s --> B[usb_bridge.py<br/>localhost:8000]
  R -- USB serial, JSON 20×/s --> B
  B -- Server-Sent Events --> P[Dashboard in the browser]
  P --> H[3D hands<br/>Three.js]
  P --> S[Bent / straight per finger<br/>→ word or sentence]
  S --> V[Speech<br/>Web Speech API]
```

1. **Firmware** (`src/main.cpp`): each ESP32 reads its five flex sensors (16-sample average) and the motion sensor,
   and prints one JSON reading per line over USB about 20 times a second.
2. **Bridge** (`usb_bridge.py`): finds each glove's USB port, serves the web page and streams each glove's
   readings to it. Gloves can be plugged in and out while it runs.
3. **Dashboard** (`data/`): turns each finger into 0/1, moves the 3D hands, detects waving from the gyro and
   accelerometer, and holds a shape for 0.8 s before speaking it, once.

## Hardware

Per glove:

| Part | Notes |
|---|---|
| ESP32 dev board | CP210x USB, Arduino core 3.x |
| 5 × flex sensor | one per finger, in a voltage divider to an ADC1 pin |
| MPU6050 / MPU6500 | I²C on SDA 21, SCL 22 (clones with WHO_AM_I `0x70` are supported) |
| Resistors + USB cable | the USB cable powers the glove and carries the data |

<div align="center">
<img src="images/SmartSignPic8.png" alt="Wiring schematic: ESP32, five flex sensors, MPU6050" width="55%">
<img src="images/SmartSignPic1.jpg" alt="Assembled glove" width="25%">
</div>

Our two gloves ended up wired to different pins, so each glove's finger-to-pin map lives in `data/main.js`:

| Finger | Right glove pin | Left glove pin |
|---|---|---|
| Thumb | 35 | 35 |
| Index | 32 | 36 (VP) |
| Middle | 39 (VN) | 34 |
| Ring | 36 (VP) | 32 |
| Pinky | 34 | 39 (VN) |

## Quick start

You need [PlatformIO](https://platformio.org/) (`pip install platformio`) and Python 3 with `pyserial`
(installed with PlatformIO).

**1. Flash each glove** (plug it in, then):

```bash
pio run -e right -t upload
pio run -e left  -t upload
```

**2. Plug both gloves into the laptop and start the bridge:**

```bash
python usb_bridge.py
```

**3. Open <http://localhost:8000>.** The *Left glove* / *Right glove* pills turn green as each glove streams.
Keep your hands flat and still for the first 2 seconds: each finger learns its resting value then.

> **No gloves?** The **Practice** tab has sliders for every finger, so you can try the whole page without hardware.

<details>
<summary>Other ways to connect (ESP-NOW wireless hub, Wi-Fi)</summary>

- **Wi-Fi:** set `USE_WIFI = true` and your network in `src/main.cpp`, flash with `-t upload -t uploadfs`, and open
  `http://right.local`. Networks with client isolation (many college and office networks) block this; use USB.
- **ESP-NOW hub (wireless, on by default):** a third ESP32 on the laptop (`pio run -e hub -t upload`) receives
  both gloves over ESP-NOW, so the gloves can run on battery; `usb_bridge.py` reads the hub like a glove. The hub's
  MAC address is set in `src/glove_link.h`. Set `USE_ESPNOW = false` in `src/main.cpp` for USB only.

</details>

## Using the dashboard

| Tab | What it's for |
|---|---|
| **Live** | Each finger's bend, per glove, and a terminal with the raw pin readings and bridge messages |
| **Calibrate** | Records *hand flat* then *fist* to save each finger's exact range |
| **Train** | Teach your own signs: pick a name, press *Record 2 seconds*, sign it 5–10 times. Saved in the browser; export/import as JSON |
| **Practice** | Sliders that bend the 3D fingers without hardware |

The translation box shows the latest sign in large type, with a running line of everything translated so far
underneath. **Sound on/off** mutes the voice.

## What the signs say

**One glove:** 32 words, the same for either hand:

| Shape | Says | Shape | Says | Shape | Says | Shape | Says |
|---|---|---|---|---|---|---|---|
| 00000 | Yes | 01000 | One | 10000 | Good | 11000 | L |
| 00001 | I | 01001 | Awesome | 10001 | Call me | 11001 | I love you |
| 00010 | Please | 01010 | Wait | 10010 | Home | 11010 | Come here |
| 00011 | Thank you | 01011 | Eat | 10011 | Friend | 11011 | Love |
| 00100 | Sorry | 01100 | Peace | 10100 | Where? | 11100 | Three |
| 00101 | Help | 01101 | Drink | 10101 | What? | 11101 | See you later |
| 00110 | Stop | 01110 | Water | 10110 | Go | 11110 | Good morning |
| 00111 | OK | 01111 | Four | 10111 | Perfect | 11111 | Hello |

**Two gloves:** the left hand picks one of 32 sentences (*Hello, Welcome, Thank you for coming, This is our
project, Do you have any questions?, …*) and the right hand one of 32 people to address (*everyone, respected
judges, dear audience, …*, or open hand for the sentence alone). Examples:

| Left | Right | Says |
|---|---|---|
| 11111 | 00000 | Hello, everyone. |
| 00011 | 00100 | Thank you for coming, respected judges. |
| 01001 | 00110 | This is our project, dear audience. |
| 11000 | 00000 | Do you have any questions, everyone? |

All 1,024 combinations, with pictures of both hands, are in **[Sign_Guide.docx](Sign_Guide.docx)**. Change any
phrase in `SIGNS`, `LEFT_SENTENCES` or `RIGHT_AUDIENCE` in `data/main.js`, then run `python make_sign_guide.py`
to rebuild the guide.

## Tuning a glove

Real flex sensors all read differently. These settings are on each glove in `GLOVES` in `data/main.js`:

| Setting | Example | Meaning |
|---|---|---|
| `pins` | `{ thumb: 35, … }` | which ADC pin each finger is wired to |
| `bendAt` | `{ Middle: 40 }` | fixed raw reading at or above which the finger is bent |
| `foldBelow` | `{ Pinky: 15 }` | for a sensor that *drops* when bent: at or below this, bent |
| `bentOn` | `{ Ring: 0.2 }` | bend at 20 % of the finger's learned range instead of 30 % |
| `gyroAxis`, `gyroSign` | | which gyro axis turns the 3D hand which way |

Fingers without a fixed setting learn their range automatically (or from the Calibrate tab). Wave detection
sensitivity is `GYRO_MIN_SWING` in `data/model.js`.

## Project structure

```
src/main.cpp          glove firmware: sensors → JSON over USB (Wi-Fi / ESP-NOW optional)
src/hub.cpp           optional ESP-NOW hub firmware
src/glove_link.h      shared ESP-NOW packet format and MAC addresses
platformio.ini        build envs: right, left, hub
usb_bridge.py         serves the page and streams both gloves from USB
data/index.html       dashboard layout
data/main.js          3D hands, finger logic, translation, training, calibration
data/model.js         wave detection, sign-trainer KNN, sentence model inference
data/style.css        dashboard styles
data/hand.glb         3D hand model
train_model.py        trains data/model.json from data/SensorData.csv (scikit-learn)
test_model.mjs        checks the models and wave detection: node test_model.mjs
make_sign_guide.py    builds Sign_Guide.docx from the phrase tables
```

## Credits

Built on the [Smart Sign Language Translator Glove](https://github.com/Gill003/Smart-Sign-Language-Translator-Glove)
by Bhavjot Gill and Arvind Dhaliwal (single glove, ESP32 web server, KNN, 3D hand). This version adds the second glove,
USB bridge, per-finger 0/1 logic, two-hand sentences, gyro wave detection, in-browser training and the redesigned
dashboard.

- 3D hand: [Kirilbt/hand-armature](https://github.com/Kirilbt/hand-armature), rendered with [Three.js](https://threejs.org/)
- Animation: [GSAP](https://gsap.com/) · Voice: Web Speech API
- ESP32 references: [Random Nerd Tutorials](https://randomnerdtutorials.com/getting-started-with-esp32/),
  [SunFounder ESP32 kit](https://docs.sunfounder.com/projects/esp32-starter-kit/en/latest/components/component_esp32_extension.html)
