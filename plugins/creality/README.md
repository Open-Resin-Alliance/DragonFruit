# Creality Plugin

Built-in DragonFruit complex plugin providing Creality Halot printer profiles and native `.cxdlpv4` container encoding.

## Supported Printers

### Creality Halot Mage 8K (`CL-103L`)

| Specification | Value |
| --- | --- |
| Hardware Model ID | `CL-103L` |
| LCD Panel | 10.3-inch 8K monochrome LCD (`7680 × 4320`) |
| XY Pixel Pitch | `29.7 µm × 29.7 µm` (square pixels) |
| Build Volume | `228.096 × 128.304 × 230 mm` |
| Screen Orientation | `mirrorX: true`, `mirrorY: false` (horizontal mirror required for correct physical orientation) |
| UV Light Source | 405 nm Integral Light Source (`5000 ± 10% µW/cm²`) |
| Grayscale / AA | 8-bit panel; `.cxdlpv4` encodes 7-bit (128-level) grayscale RLE |
| Native Output Format | `.cxdlpv4` (CXDLP v4, `CXSW3DV2` header, unencrypted, CRC-32 footer) |
| Connectivity | USB drive |

## Default `.cxdlpv4` Print Settings

The local material settings schema (`twostage` default, `simple` also available) uses safe defaults suited to the 10.3-inch FEP vat (`228 × 128 mm`), `5000 µW/cm²` UV light source, and dual-rail Z-axis:

- **Two-Stage Motion Control (TSMC)** enabled by default (`settingsMode: "twostage"`):
  - Slow peel (`3 mm` at `60 mm/min`, `45 mm/min` on burn-in) followed by fast clearance lift (`4 mm` at `180 mm/min`, `7 mm` total).
  - Fast retract (`180 mm/min`) tapering to slow settle (`60 mm/min` over the final `2 mm`).
- **Wait Before Cure (`2.0 s` default)** gives displaced resin time to settle before UV exposure starts.
- **Transition Layers (`8` default)** linearly interpolate exposure and motion parameters from burn-in layers down to normal layers.

## `.cxdlpv4` Encoder Notes

- Streams encoded layer payloads to a temporary scratch file during parallel RLE rasterization so large 8K / 3DAA jobs remain memory-bounded.
- Writes dual RGB15 RLE touchscreen previews (`120 × 120` small, `300 × 300` large), `PrintParameters` (68 bytes, storing total lift distances for firmware/UVtools compatibility), `SlicerInfo` (76 bytes), per-layer `LayerDef` (40 bytes) and `LayerDefEx` (44 bytes), and the CXDLPv4 big-endian CRC-32 checksum (`init = 0`, polynomial `0xEDB88320`, no final XOR).
- Implements `read_layer_preview_png` so DragonFruit's slice previewer can inspect individual layers of exported `.cxdlpv4` files.
