import assert from 'node:assert/strict';
import test from 'node:test';
import { act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { settle, withProviders } from '@/utils/__tests__/helpers/renderDom';
import type { useSceneCollectionManager } from '@/features/scene/useSceneCollectionManager';
import { usePrintingPreviewManager } from '../usePrintingPreviewManager';

type Scene = ReturnType<typeof useSceneCollectionManager>;
type Preview = ReturnType<typeof usePrintingPreviewManager>;
type Mode = Scene['mode'];

/** Layers 1–3 have a preview image; the rest have none yet. */
const layerPreviewUrlAt = (layer: number) => (layer <= 3 ? `blob:preview/${layer}` : null);

async function mount(initialMode: Mode) {
  const ref: { preview: Preview | null } = { preview: null };
  function Probe({ mode }: { mode: Mode }) {
    const preview = usePrintingPreviewManager({
      // The hook reads nothing from the scene but its mode.
      scene: { mode } as Scene,
      activePrinterProfile: null,
      printingPreviewTotalLayers: 10,
      layerPreviewUrlAt,
      printingArtifact: null,
    });
    useEffect(() => {
      ref.preview = preview;
    });
    return null;
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (mode: Mode) => act(async () => root.render(withProviders(<Probe mode={mode} />)));
  await render(initialMode);
  return {
    get preview() {
      assert.ok(ref.preview);
      return ref.preview;
    },
    render,
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

/** Zooms in without a viewport, so the zoom lands without a pan. */
function zoomIn(preview: Preview) {
  preview.handlePrintingPreviewWheel(new WheelEvent('wheel', { deltaY: -500, cancelable: true }));
}

test('leaving printing starts the layer preview over', async () => {
  const tree = await mount('printing');
  try {
    await act(async () => tree.preview.handlePrintingLayerChange(5));
    await act(async () => {
      zoomIn(tree.preview);
      tree.preview.handlePrintingLayerScrubStart();
      tree.preview.handleSceneLayerScrubStart();
    });
    assert.equal(tree.preview.printingDisplayedLayer, 5);
    assert.ok(tree.preview.printingPreviewZoom > 1);
    assert.equal(tree.preview.isPrintingLayerScrubbing, true);
    assert.equal(tree.preview.isSceneLayerScrubbing, true);

    await tree.render('prepare');
    await settle(250);
    assert.equal(tree.preview.printingDisplayedLayer, 1);
    assert.equal(tree.preview.printingPreviewZoom, 1);
    assert.deepEqual(tree.preview.printingPreviewPan, { x: 0, y: 0 });
    assert.equal(tree.preview.isPrintingLayerScrubbing, false);
    assert.equal(tree.preview.isSceneLayerScrubbing, false);
    assert.equal(tree.preview.isPrintingPreviewSettled, false, 'no settle timer survives the switch');
    assert.equal(tree.preview.printingPreviewSettledRef.current, false);
  } finally {
    await tree.unmount();
  }
});

test('entering printing resets the zoom and keeps the layer', async () => {
  const tree = await mount('prepare');
  try {
    await act(async () => tree.preview.handlePrintingLayerChange(2));
    await act(async () => zoomIn(tree.preview));
    assert.ok(tree.preview.printingPreviewZoom > 1);

    await tree.render('printing');
    assert.equal(tree.preview.printingPreviewZoom, 1);
    assert.equal(tree.preview.printingDisplayedLayer, 2);
    assert.equal(tree.preview.isPrintingPreviewSettled, false);
    await settle(250);
    assert.equal(tree.preview.isPrintingPreviewSettled, true, 'the layer with a preview settles');
  } finally {
    await tree.unmount();
  }
});

test('a layer with no preview drops the loaded image and the settled canvas', async () => {
  const tree = await mount('printing');
  try {
    await settle(250);
    assert.equal(tree.preview.selectedPrintingLayerPreviewUrl, 'blob:preview/1');
    assert.equal(tree.preview.isPrintingPreviewSettled, true);
    await act(async () => {
      tree.preview.setPrintingPngLoadedUrl('blob:preview/1');
      tree.preview.setIsPrintingSettledCanvasReady(true);
    });

    await act(async () => tree.preview.handlePrintingLayerChange(2));
    assert.equal(tree.preview.isPrintingSettledCanvasReady, false, 'a new image needs a new canvas');
    assert.equal(tree.preview.isPrintingPngLoaded, false);
    await act(async () => tree.preview.setIsPrintingSettledCanvasReady(true));

    await act(async () => tree.preview.handlePrintingLayerChange(5));
    assert.equal(tree.preview.selectedPrintingLayerPreviewUrl, null);
    assert.equal(tree.preview.printingPngLoadedUrl, null);
    assert.equal(tree.preview.printingPreviewPngUrlForDisplay, null);
    assert.equal(tree.preview.isPrintingSettledCanvasReady, false);
    assert.equal(tree.preview.isPrintingPreviewSettled, false);
  } finally {
    await tree.unmount();
  }
});
