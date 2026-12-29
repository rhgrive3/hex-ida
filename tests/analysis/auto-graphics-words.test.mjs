/** REG-3D-WORDS: 3D names of engines that are not in the lists of whole names.
 * Every positive is a name or text of OpenMW, Luanti, Red Eclipse, Pioneer or
 * bzflag; the texts of the 2D games are from Angband, Crawl and NetHack. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyGraphics } from '../../js/analysis/auto-graphics-report.js';

async function kinds(names) {
  const strings = names.map((text, i) => ({ text, addr:0x1000n + BigInt(i) * 0x100n, byteLen:text.length + 1 }));
  const groups = await classifyGraphics({ strings });
  const out = {};
  for (const [field, group] of Object.entries(groups)) for (const hit of group.matches) out[hit.name] = `${field}:${hit.kind}`;
  return out;
}

test('names of real 3D games are leads', async () => {
  const expected = {
    N8MWScript2Ai16OpGetLineOfSightINS_11ExplicitRefEEE:'visibility:lineOfSight', line_of_sight:'visibility:lineOfSight',
    N8MWRender3Sun17OcclusionCallbackE:'visibility:occlusionQuery', glBeginOcclusionQueryNV:'visibility:occlusionQuery',
    GL_HP_occlusion_test:'visibility:occlusionQuery', _cullOccluders:'visibility:occlusionQuery',
    'MapBlocks frustum culled [#]':'visibility:frustumCull', 'computeLightViewFrustumPolytope()':'visibility:frustumCull',
    N9SceneUtil20InitBoneCacheVisitorE:'boneCoords:skeletonRef', N5scene13BoneSceneNodeE:'boneCoords:skeletonRef',
    'could not find bone %s for tag %s':'boneCoords:skeletonRef', 'not loading a skeletal model':'boneCoords:skeletonRef',
    get_bone_position:'boneCoords:boneTransform', BoneOffset:'boneCoords:boneTransform',
    N5scene11SkinnedMeshE:'boneCoords:skinning', 'Irr: HW skinning use [%]':'boneCoords:skinning',
    _ZN3osg5State21applyProjectionMatrixEPKNS_10RefMatrixdE:'viewProj:projectionMatrix', 'Projection matrix after clamping ':'viewProj:projectionMatrix',
    _ZNK3osg6Camera20getInverseViewMatrixEv:'viewProj:viewMatrix', m_ShadowViewProj:'viewProj:viewProjMatrix', CC_MVPMatrix:'viewProj:viewProjMatrix',
  };
  assert.deepEqual(await kinds(Object.keys(expected)), expected);
});

test('monsters, windows, shading and parts of words are not', async () => {
  assert.deepEqual(await kinds(['a skeleton', 'Skeleton Warrior', 'trombone position', 'backbone_index', 'wishbone matrix', 'wishBonehead', 'target_bones',
    'my_boneMatrices_v2', '_Z16GetBoneMatrixFooi', 'myWorldToScreenHelper', 'bones file', 'reviewMatrix', 'preview matrix', 'interview projection', 'ambient occlusion',
    'ambientOcclusionStrength', 'visible window', 'SetVisibility', 'guiskinned', 'GUI skinning', 'line of site', 'projection', 'frustum',
    '%s in line of sight', 'The %s arcs out of your line of sight!', 'show floor outside line of sight differently', 'bone', '', '_', 'view', 'viewmatrixes']), {});
});

test('REG-3D-ESCAPED-SPACE: a name at the start of a line in shader text is read', async () => {
  // The string list shows a line break as the two characters `\\n`.
  assert.deepEqual(await kinds(['gl_Position =\\nprojectionMatrix * v;', 'a;\\tgetInverseViewMatrix()', '\\r\\nViewProjection', '\\nGL_DEPTH_TEST']), {
    'gl_Position =\\nprojectionMatrix * v;':'viewProj:projectionMatrix', 'a;\\tgetInverseViewMatrix()':'viewProj:viewMatrix',
    '\\r\\nViewProjection':'viewProj:viewProjMatrix', '\\nGL_DEPTH_TEST':'depthState:depthEnable' });
});

test('REG-3D-PROSE: a sentence with the words "view projection" names no matrix', async () => {
  assert.deepEqual(await kinds(['Choose the view projection of the map', 'Scale the world to viewport size', 'a new view, projected']), {});
  assert.deepEqual(await kinds(['view projection matrix', 'view_projection', 'worldToViewport']), { 'view projection matrix':'viewProj:viewProjMatrix',
    view_projection:'viewProj:viewProjMatrix', worldToViewport:'viewProj:worldToScreen' });
});
