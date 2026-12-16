import { describe, it } from 'node:test';
import assert from 'node:assert';
import { addSupportEntity, resetStore } from '@/supports/state';
import { collectAllSupportIds } from '../useSupportInteractionManager';

function makeTwig(id: string, modelId: string) {
  return {
    id,
    modelId,
    segments: [
      {
        id: `${id}-seg`,
        type: 'straight',
        diameter: 0.6,
        bottomJoint: { id: `${id}-j0`, pos: { x: 0, y: 0, z: 1 }, diameter: 0.7 },
        topJoint: { id: `${id}-j1`, pos: { x: 0, y: 0, z: 5 }, diameter: 0.7 },
      },
    ],
  } as never;
}

describe('support mode Select All scope', () => {
  it('collects only the active model\'s supports', () => {
    resetStore();
    addSupportEntity('twig', makeTwig('twig-a1', 'model-a'));
    addSupportEntity('twig', makeTwig('twig-a2', 'model-a'));
    addSupportEntity('twig', makeTwig('twig-b1', 'model-b'));

    assert.deepStrictEqual(
      collectAllSupportIds('model-a').sort(),
      ['twig-a1', 'twig-a2'],
    );
    assert.deepStrictEqual(collectAllSupportIds('model-b'), ['twig-b1']);
  });

  it('collects the whole plate when no model is active', () => {
    resetStore();
    addSupportEntity('twig', makeTwig('twig-a1', 'model-a'));
    addSupportEntity('twig', makeTwig('twig-b1', 'model-b'));

    assert.deepStrictEqual(
      collectAllSupportIds(null).sort(),
      ['twig-a1', 'twig-b1'],
    );
  });

  it('returns nothing for a model with no supports', () => {
    resetStore();
    addSupportEntity('twig', makeTwig('twig-a1', 'model-a'));

    assert.deepStrictEqual(collectAllSupportIds('model-c'), []);
  });
});
