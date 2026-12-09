import { registerSupportProxyGeometry } from '../../proxyGeometry/seam';
import { getFinalSocketPosition } from '../../SupportPrimitives/ContactCone';
import { inlineRootId } from '../../supportTypeRegistry';
import type { Stump } from '../../types';

/**
 * A stump has an inline frustum root (no Roots store entry). Legacy/manual and
 * ultra-low stumps carry `segments: []` directly under `contactCone`; auto-placed
 * short-trunk stumps carry a vertical shaft segment and top socket joint above the
 * root frustum, emitted through the shared segment/joint batch sinks.
 */
registerSupportProxyGeometry<Stump>('stump', (stump, ctx) => {
  ctx.pushRoot({
    id: inlineRootId(stump.id),
    supportId: stump.id,
    modelId: stump.modelId,
    basePos: stump.rootPos,
    bottomRadius: Math.max(0.001, stump.rootBaseDiameter / 2),
    topRadius: Math.max(0.001, (stump.segments[0]?.diameter ?? stump.rootTopDiameter) / 2),
    effectiveDiskHeight: 0.1,
    coneHeight: Math.max(0, stump.rootHeight),
  });

  if (stump.segments.length > 0) {
    if (ctx.includeDetailedPrimitives && stump.joint) {
      ctx.pushJoint({
        id: stump.joint.id,
        pos: stump.joint.pos,
        diameter: stump.joint.diameter,
        supportId: stump.id,
        modelId: stump.modelId,
      });
    }

    let currentStart = stump.joint.pos;
    for (const segment of stump.segments) {
      if (ctx.includeDetailedPrimitives && segment.bottomJoint) {
        ctx.pushJoint({
          id: segment.bottomJoint.id,
          pos: segment.bottomJoint.pos,
          diameter: segment.bottomJoint.diameter,
          supportId: stump.id,
          modelId: stump.modelId,
        });
      }

      if (segment.bottomJoint) currentStart = segment.bottomJoint.pos;
      const end = segment.topJoint?.pos
        ?? (stump.contactCone ? getFinalSocketPosition(stump.contactCone) : currentStart);

      ctx.pushSegmentShafts(segment, currentStart, end, stump.id, stump.modelId);

      if (ctx.includeDetailedPrimitives && segment.topJoint) {
        ctx.pushJoint({
          id: segment.topJoint.id,
          pos: segment.topJoint.pos,
          diameter: segment.topJoint.diameter,
          supportId: stump.id,
          modelId: stump.modelId,
        });
      }

      currentStart = end;
    }
  }

  if (ctx.includeDetailedPrimitives && stump.contactCone) {
    ctx.pushCone({
      ...stump.contactCone,
      supportId: stump.id,
      modelId: stump.modelId,
    });
  }
});
