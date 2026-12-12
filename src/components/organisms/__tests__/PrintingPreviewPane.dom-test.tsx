import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { setupI18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import type * as THREE from 'three';
import { PrintingPreviewPane, type PrintingPreviewPaneProps } from '../PrintingPreviewPane';

const noop = () => {};

function paneProps(handlePrintingPreviewWheel: (event: WheelEvent) => void): PrintingPreviewPaneProps {
  return {
    printingPreviewTotalLayers: 0,
    printingSelectedLayer: 1,
    handlePrintingLayerChange: noop,
    handlePrintingLayerScrubStart: noop,
    handlePrintingLayerScrubEnd: noop,
    printingCurrentHeightMm: null,
    slicingHeightMm: 10,
    printingPreviewViewportRef: createRef<HTMLDivElement>(),
    printingPreviewCursor: 'default',
    handlePrintingPreviewWheel,
    handlePrintingPreviewPointerDown: noop,
    handlePrintingPreviewPointerMove: noop,
    handlePrintingPreviewPointerEnd: noop,
    printingPreviewTargetResolution: null,
    activePrinterProfile: null,
    printingPreviewVisualTransform: null,
    models: [],
    supportGroupRef: createRef<THREE.Group>(),
    supportVersion: '0',
    printingPreviewScrubUpscaleTransform: null,
    printingPreviewPngUrlForDisplay: null,
    isPrintingPngLoaded: false,
    selectedPrintingLayerPreviewUrl: null,
    usePrintingSettledHiResCanvas: false,
    printingPreviewCanvasRef: createRef<HTMLCanvasElement>(),
    isPrintingSettledCanvasReady: false,
  };
}

test('a wheel tick over the layer preview zooms once and keeps the page from scrolling', async () => {
  const wheels: WheelEvent[] = [];
  const props = paneProps((event) => {
    event.preventDefault();
    wheels.push(event);
  });
  // React listens to wheel passively on the root, where preventDefault is ignored;
  // the test DOM does not enforce that, so check the listener the viewport gets.
  const wheelListeners: Array<{ target: EventTarget; options: unknown }> = [];
  let owner: object | null = document.createElement('div');
  while (owner && !Object.prototype.hasOwnProperty.call(owner, 'addEventListener')) owner = Object.getPrototypeOf(owner);
  const target = owner as EventTarget;
  const addEventListener = target.addEventListener;
  target.addEventListener = function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
    if (type === 'wheel') wheelListeners.push({ target: this, options });
    return addEventListener.call(this, type, listener, options);
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <I18nProvider i18n={setupI18n({ locale: 'en', messages: { en: {} } })}>
          <PrintingPreviewPane {...props} />
        </I18nProvider>,
      );
    });
  } finally {
    target.addEventListener = addEventListener;
  }
  const viewport = props.printingPreviewViewportRef.current;
  assert.ok(viewport);
  assert.deepEqual(
    wheelListeners.filter((entry) => entry.target === viewport).map(({ options }) => options),
    [{ passive: false }],
    'the viewport listens for itself, without the passive flag React puts on the root',
  );

  const wheel = new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true });
  await act(async () => {
    viewport.dispatchEvent(wheel);
  });
  assert.equal(wheels.length, 1);
  assert.equal(wheel.defaultPrevented, true);

  await act(async () => root.unmount());
  container.remove();
  viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, cancelable: true }));
  assert.equal(wheels.length, 1, 'the listener leaves with the pane');
});
