# File Formats Reference

DragonFruit works with both scene and geometry formats.

## VOXL (`.voxl`)

Native DragonFruit scene format.

- Stores scene metadata, model transforms, supports, and optional extensions.
- Uses the binary chunk container (compat floor `2`, or `3` when identical geometry is shared between models).
- The obsolete V1 JSON profile is no longer read; opening such a file reports that it was saved by an unsupported version.

## STL

Primary mesh import/export format for geometry workflows.

- Used for model ingestion and print-ready mesh exchange.
- Export path includes support/raft geometry when configured.

## STEP (`.step`, `.stp`)

CAD B-rep import. A STEP stores surfaces, not triangles, so the desktop app
tessellates it on import: one model per placed solid, converted to millimetres
from the file's own unit. **Import Defaults → STEP Import Quality** chooses
Fine, Standard or Coarse (Fine by default). A STEP has no support section, so
it is imported as model geometry as-is. Import is refused with a reason (for
example, a face whose boundary does not lie on its surface) rather than
importing a model with missing faces.

- Not available in the browser build, which has no native tessellator.
- Assemblies inside the file keep their placements; a component whose shape
  lives in another document is refused.

## 3MF (`.3mf`)

Supported export format for model + support workflows.

- Available as an export target alongside STL and VOXL.
- Useful when you want a packaged manufacturing-ready artifact.

## LYS (`.lys`) import path

Lychee scene import is supported through the built-in LYS plugin integration.

- Geometry extracted from binary mesh payloads.
- Scene transform and support reconstruction mapped into DragonFruit structures.

For implementation details, see [Developer Formats](../dev/formats.md).
