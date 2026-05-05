import './style.css';

import * as THREE from 'three';
import { ColladaLoader } from 'three/examples/jsm/loaders/ColladaLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import URDFLoader from 'urdf-loader';

const OPENARM_DESCRIPTION_BASE =
  'https://raw.githubusercontent.com/anvil-robotics/openarm_description/main';

const ARM_ROLE: Record<number, string> = {
  1: 'Base yaw',
  2: 'Shoulder pitch',
  3: 'Shoulder roll',
  4: 'Elbow',
  5: 'Wrist pitch',
  6: 'Wrist roll',
  7: 'Wrist yaw',
};

type UrdfJointLite = {
  jointType: string;
  limit: { lower: number; upper: number };
  jointValue: number[];
};

type UrdfRobot = THREE.Object3D & {
  joints: Record<string, UrdfJointLite>;
  setJointValue(name: string, ...v: number[]): boolean;
};

type JointControl = {
  setRadians: (rad: number) => void;
  getRadians: () => number;
};

type JointUiRefs = {
  card: HTMLDivElement;
  input: HTMLInputElement;
};

type HighlightTarget = {
  mesh: THREE.Mesh;
  originalMaterials: THREE.Material | THREE.Material[];
  originalEdge?: { line: THREE.LineSegments; material: THREE.LineBasicMaterial; color: number; opacity: number };
};

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function mountApp(root: HTMLElement) {
  root.innerHTML = '';

  const panel = el('div', 'panel');
  const panelScroll = el('div', 'panel-scroll');
  panel.append(panelScroll);

  const viewport = el('div', 'viewport');
  const loaderOverlay = el('div', 'loader');
  loaderOverlay.textContent = 'Loading…';
  viewport.append(loaderOverlay);

  root.append(panel, viewport);

  const scene = new THREE.Scene();
  // CAD / Blender viewport style background.
  scene.background = new THREE.Color(0xf5f7fa);
  scene.environment = null;

  const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 100);
  camera.position.set(2.2, 1.4, 2.4);

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.shadowMap.enabled = false;
  viewport.insertBefore(renderer.domElement, loaderOverlay);

  // Simple CAD-ish lighting: bright, even, with some form shading.
  scene.add(new THREE.AmbientLight(0xffffff, 0.7));
  scene.add(new THREE.HemisphereLight(0xffffff, 0xdfe6ee, 0.65));
  const key = new THREE.DirectionalLight(0xffffff, 0.55);
  key.position.set(4, 7, 5);
  scene.add(key);

  const grid = new THREE.GridHelper(4, 40, 0xcfd6df, 0xe6ebf2);
  grid.position.y = 0;
  scene.add(grid);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;

  const jointRegistry = new Map<string, JointControl>();
  const armJointNames: string[] = [];
  const jointUi = new Map<string, JointUiRefs>();
  let selectedJointName: string | null = null;

  // Hover highlighting (slider -> 3D).
  const HIGHLIGHT_COLOR = new THREE.Color(0x2f80ed);
  let activeHighlight: { jointName: string; targets: HighlightTarget[] } | null = null;

  function clearHighlight() {
    if (!activeHighlight) return;
    for (const t of activeHighlight.targets) {
      t.mesh.material = t.originalMaterials;
      if (t.originalEdge) {
        t.originalEdge.material.color.setHex(t.originalEdge.color);
        t.originalEdge.material.opacity = t.originalEdge.opacity;
        t.originalEdge.material.needsUpdate = true;
      }
    }
    activeHighlight = null;
  }

  function collectHighlightTargets(rootObj: THREE.Object3D): HighlightTarget[] {
    const targets: HighlightTarget[] = [];
    rootObj.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      const mesh = o;
      const originalMaterials = mesh.material;

      // Find our CAD edge overlay if present.
      const edgeObj = mesh.getObjectByName('cadEdges');
      let originalEdge: HighlightTarget['originalEdge'];
      if (edgeObj && edgeObj instanceof THREE.LineSegments) {
        const mat = edgeObj.material;
        if (mat instanceof THREE.LineBasicMaterial) {
          originalEdge = {
            line: edgeObj,
            material: mat,
            color: mat.color.getHex(),
            opacity: mat.opacity,
          };
        }
      }

      targets.push({ mesh, originalMaterials, originalEdge });
    });
    return targets;
  }

  function applyHighlightToTargets(targets: HighlightTarget[]) {
    for (const t of targets) {
      const highlightMaterial = (m: THREE.Material) => {
        const hm = m.clone();
        // All our CAD materials have `color`.
        const anyM = hm as unknown as { color?: THREE.Color };
        if (anyM.color && anyM.color.isColor) {
          anyM.color = anyM.color.clone();
          anyM.color.lerp(HIGHLIGHT_COLOR, 0.55);
        }
        return hm;
      };

      if (Array.isArray(t.originalMaterials)) {
        t.mesh.material = t.originalMaterials.map(highlightMaterial);
      } else {
        t.mesh.material = highlightMaterial(t.originalMaterials);
      }

      if (t.originalEdge) {
        t.originalEdge.material.color.copy(HIGHLIGHT_COLOR);
        t.originalEdge.material.opacity = Math.min(1, t.originalEdge.opacity + 0.45);
        t.originalEdge.material.needsUpdate = true;
      }
    }
  }

  function highlightJoint(jointName: string | null) {
    if (!robotRef || !('joints' in robotRef)) return;
    if (!jointName) {
      clearHighlight();
      return;
    }
    if (activeHighlight?.jointName === jointName) return;

    clearHighlight();
    const jointObj = (robotRef as any).joints?.[jointName] as THREE.Object3D | undefined;
    if (!jointObj) return;

    // Highlight the joint's child link subtree (joint object contains the moving part).
    const targets = collectHighlightTargets(jointObj);
    activeHighlight = { jointName, targets };
    applyHighlightToTargets(targets);
  }

  function refresh3dHighlight() {
    // Hover highlight always wins; otherwise fall back to selected.
    highlightJoint(hoverJointName ?? selectedJointName);
  }

  function selectJoint(jointName: string | null) {
    if (selectedJointName) {
      jointUi.get(selectedJointName)?.card.classList.remove('selected');
    }
    selectedJointName = jointName;
    if (!jointName) return;
    const refs = jointUi.get(jointName);
    if (!refs) return;
    refs.card.classList.add('selected');
    refs.card.scrollIntoView({ block: 'center', behavior: 'smooth' });
    refs.input.focus({ preventScroll: true });
    refresh3dHighlight();
  }

  function jointNameFromPickedObject(obj: THREE.Object3D | null): string | null {
    let cur: THREE.Object3D | null = obj;
    while (cur) {
      const anyCur = cur as any;
      // urdf-loader joints
      if (
        (anyCur.isURDFJoint || anyCur.type === 'URDFJoint' || anyCur.jointType) &&
        typeof anyCur.urdfName === 'string'
      ) {
        return anyCur.urdfName;
      }
      cur = cur.parent;
    }
    return null;
  }

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let hoverJointName: string | null = null;
  let hoverScheduled = false;
  let lastPointer: { x: number; y: number; buttons: number } | null = null;

  function updateHoverFromPointer() {
    if (!robotRef) return;
    if (!lastPointer) return;
    // Only hover-highlight when not dragging.
    if ((lastPointer.buttons ?? 0) !== 0) return;

    const rect = renderer.domElement.getBoundingClientRect();
    const x = (lastPointer.x - rect.left) / rect.width;
    const y = (lastPointer.y - rect.top) / rect.height;
    ndc.set(x * 2 - 1, -(y * 2 - 1));

    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObject(robotRef, true);
    const hit = hits.find((h) => h.object instanceof THREE.Mesh);
    const nextJoint = hit ? jointNameFromPickedObject(hit.object) : null;

    if (nextJoint !== hoverJointName) {
      hoverJointName = nextJoint;
      refresh3dHighlight();
    }
  }

  renderer.domElement.addEventListener('pointermove', (ev) => {
    lastPointer = { x: ev.clientX, y: ev.clientY, buttons: ev.buttons ?? 0 };
    if (hoverScheduled) return;
    hoverScheduled = true;
    requestAnimationFrame(() => {
      hoverScheduled = false;
      updateHoverFromPointer();
    });
  });

  renderer.domElement.addEventListener('pointerleave', () => {
    hoverJointName = null;
    lastPointer = null;
    refresh3dHighlight();
  });

  renderer.domElement.addEventListener('pointerdown', (ev) => {
    if (!robotRef) return;
    // Avoid selecting while dragging the camera.
    if ((ev.buttons ?? 0) !== 1) return;

    const rect = renderer.domElement.getBoundingClientRect();
    const x = (ev.clientX - rect.left) / rect.width;
    const y = (ev.clientY - rect.top) / rect.height;
    ndc.set(x * 2 - 1, -(y * 2 - 1));

    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObject(robotRef, true);
    const hit = hits.find((h) => h.object instanceof THREE.Mesh);
    if (!hit) return;

    const jointName = jointNameFromPickedObject(hit.object);
    if (jointName) selectJoint(jointName);
  });

  let animToken = 0;
  function cancelMotion() {
    animToken += 1;
  }

  function runNeutral() {
    cancelMotion();
    for (const name of armJointNames) {
      jointRegistry.get(name)?.setRadians(0);
    }
  }

  function runWave() {
    cancelMotion();
    const token = animToken;

    const side: 'left' | 'right' =
      selectedJointName?.includes('_right_') ? 'right' : 'left';

    const j = (n: number) => `openarm_${side}_joint${n}`;
    const c2 = jointRegistry.get(j(2));
    const c3 = jointRegistry.get(j(3));
    const c4 = jointRegistry.get(j(4));
    const c5 = jointRegistry.get(j(5));
    const c6 = jointRegistry.get(j(6));
    const c7 = jointRegistry.get(j(7));
    if (!c2 || !c3 || !c4 || !c5 || !c6 || !c7) return;
    const ctl2 = c2;
    const ctl3 = c3;
    const ctl4 = c4;
    const ctl5 = c5;
    const ctl6 = c6;
    const ctl7 = c7;

    const startPose = {
      j2: ctl2.getRadians(),
      j3: ctl3.getRadians(),
      j4: ctl4.getRadians(),
      j5: ctl5.getRadians(),
      j6: ctl6.getRadians(),
      j7: ctl7.getRadians(),
    };

    // "Lift" pose — keep the arm actually *up* by abducting at shoulder roll.
    // Signs can be counterintuitive depending on the URDF axis; these values are tuned
    // for the OpenArm viewport so the forearm points upward (not “cooking” in front).
    const liftPose = {
      j2: -1.05, // shoulder pitch
      j3: side === 'left' ? -0.65 : 0.65, // shoulder roll (abduct up, mirrored)
      j4: 1.05, // elbow
      j5: 0.25, // wrist pitch (less forward curl)
      j6: side === 'left' ? 0.12 : -0.12, // wrist roll (mirror)
      j7: 0.0, // wrist yaw (will wave)
    };

    const easeInOut = (x: number) => {
      const t = Math.min(1, Math.max(0, x));
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    };

    const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

    const t0 = performance.now();
    const liftMs = 950;
    const waveMs = 2300;
    const returnMs = 900;

    // Wave params (wrist yaw + a touch of elbow/wrist roll).
    const waves = 3.5;
    const yawAmp = 0.55;
    const rollAmp = 0.12;
    const elbowAmp = 0.08;

    function setPose(p: typeof startPose) {
      ctl2.setRadians(p.j2);
      ctl3.setRadians(p.j3);
      ctl4.setRadians(p.j4);
      ctl5.setRadians(p.j5);
      ctl6.setRadians(p.j6);
      ctl7.setRadians(p.j7);
    }

    function frame(now: number) {
      if (token !== animToken) return;
      const dt = now - t0;

      if (dt < liftMs) {
        const t = easeInOut(dt / liftMs);
        setPose({
          j2: lerp(startPose.j2, liftPose.j2, t),
          j3: lerp(startPose.j3, liftPose.j3, t),
          j4: lerp(startPose.j4, liftPose.j4, t),
          j5: lerp(startPose.j5, liftPose.j5, t),
          j6: lerp(startPose.j6, liftPose.j6, t),
          j7: lerp(startPose.j7, liftPose.j7, t),
        });
        requestAnimationFrame(frame);
        return;
      }

      const waveT = (dt - liftMs) / waveMs;
      if (waveT < 1) {
        const t = easeInOut(waveT);
        const phase = t * Math.PI * 2 * waves;
        const w = Math.sin(phase);
        setPose({
          ...liftPose,
          j7: liftPose.j7 + yawAmp * w,
          j6: liftPose.j6 + rollAmp * Math.sin(phase + Math.PI / 2) * (side === 'left' ? 1 : -1),
          j4: liftPose.j4 + elbowAmp * Math.sin(phase + Math.PI / 3),
        });
        requestAnimationFrame(frame);
        return;
      }

      const retT = (dt - liftMs - waveMs) / returnMs;
      if (retT < 1) {
        const t = easeInOut(retT);
        setPose({
          j2: lerp(liftPose.j2, startPose.j2, t),
          j3: lerp(liftPose.j3, startPose.j3, t),
          j4: lerp(liftPose.j4, startPose.j4, t),
          j5: lerp(liftPose.j5, startPose.j5, t),
          j6: lerp(liftPose.j6, startPose.j6, t),
          j7: lerp(0, startPose.j7, t),
        });
        requestAnimationFrame(frame);
        return;
      }

      // End: restore exact start pose.
      setPose(startPose);
    }

    requestAnimationFrame(frame);
  }

  function runDance() {
    cancelMotion();
    const token = animToken;

    const g = (side: 'left' | 'right', n: number) =>
      jointRegistry.get(`openarm_${side}_joint${n}`);

    const L = {
      j2: g('left', 2),
      j3: g('left', 3),
      j4: g('left', 4),
      j5: g('left', 5),
      j6: g('left', 6),
      j7: g('left', 7),
    };
    const R = {
      j2: g('right', 2),
      j3: g('right', 3),
      j4: g('right', 4),
      j5: g('right', 5),
      j6: g('right', 6),
      j7: g('right', 7),
    };
    if (
      !L.j2 || !L.j3 || !L.j4 || !L.j5 || !L.j6 || !L.j7 ||
      !R.j2 || !R.j3 || !R.j4 || !R.j5 || !R.j6 || !R.j7
    ) return;

    const start = performance.now();

    const easeInOut = (x: number) => {
      const t = Math.min(1, Math.max(0, x));
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    };
    const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

    const startPose = {
      L: {
        j2: L.j2.getRadians(),
        j3: L.j3.getRadians(),
        j4: L.j4.getRadians(),
        j5: L.j5.getRadians(),
        j6: L.j6.getRadians(),
        j7: L.j7.getRadians(),
      },
      R: {
        j2: R.j2.getRadians(),
        j3: R.j3.getRadians(),
        j4: R.j4.getRadians(),
        j5: R.j5.getRadians(),
        j6: R.j6.getRadians(),
        j7: R.j7.getRadians(),
      },
    };

    // 8-count routine at ~110 BPM (feels “badass” without being chaotic).
    const bpm = 110;
    const beatMs = 60000 / bpm;
    const totalBeats = 16; // two bars of 8
    const dur = beatMs * totalBeats;

    // Helper for “hit” poses: quick snap then settle.
    const hit = (t: number) => {
      const a = Math.sin(t * Math.PI);
      return a * a;
    };

    function setLR(
      side: 'L' | 'R',
      p: { j2: number; j3: number; j4: number; j5: number; j6: number; j7: number },
    ) {
      const ctl = side === 'L' ? L : R;
      ctl.j2!.setRadians(p.j2);
      ctl.j3!.setRadians(p.j3);
      ctl.j4!.setRadians(p.j4);
      ctl.j5!.setRadians(p.j5);
      ctl.j6!.setRadians(p.j6);
      ctl.j7!.setRadians(p.j7);
    }

    function frame(now: number) {
      if (token !== animToken) return;
      const dt = now - start;
      if (dt >= dur) {
        // Smoothly return to start pose.
        const t = easeInOut(Math.min(1, (dt - dur) / (beatMs * 2)));
        setLR('L', {
          j2: lerp(L.j2!.getRadians(), startPose.L.j2, t),
          j3: lerp(L.j3!.getRadians(), startPose.L.j3, t),
          j4: lerp(L.j4!.getRadians(), startPose.L.j4, t),
          j5: lerp(L.j5!.getRadians(), startPose.L.j5, t),
          j6: lerp(L.j6!.getRadians(), startPose.L.j6, t),
          j7: lerp(L.j7!.getRadians(), startPose.L.j7, t),
        });
        setLR('R', {
          j2: lerp(R.j2!.getRadians(), startPose.R.j2, t),
          j3: lerp(R.j3!.getRadians(), startPose.R.j3, t),
          j4: lerp(R.j4!.getRadians(), startPose.R.j4, t),
          j5: lerp(R.j5!.getRadians(), startPose.R.j5, t),
          j6: lerp(R.j6!.getRadians(), startPose.R.j6, t),
          j7: lerp(R.j7!.getRadians(), startPose.R.j7, t),
        });
        if (t < 1) requestAnimationFrame(frame);
        return;
      }

      const beat = dt / beatMs;          // 0..totalBeats
      const barBeat = beat % 8;          // 0..8
      const t = dt / 1000;

      // Groove (continuous) — shoulders + elbows bounce.
      const groove = 0.18 * Math.sin(t * Math.PI * 2 * (bpm / 60));
      const groove2 = 0.08 * Math.sin(t * Math.PI * 2 * (bpm / 60) * 2.0 + 1.1);

      // Alternating “hits” every beat: left/right accents.
      const isLeftHit = Math.floor(beat) % 2 === 0;
      const localBeatT = beat - Math.floor(beat);
      const hitEnv = hit(Math.min(1, localBeatT / 0.55));

      // Build poses.
      // NOTE: OpenArm shoulder pitch (J2) sign differs per arm:
      // - Left arm: -90° is T-pose
      // - Right arm: +90° is T-pose
      // So for symmetric motion we mirror J2 sign across arms.
      const baseLift = {
        j2: -1.05, // left side "lift" direction; right will be mirrored (+)
        j4: 0.95,
        j5: 0.18,
      };

      // Roll the arms outward (mirror) and exaggerate on hit side.
      // OpenArm: left shoulder roll abduction is +, right is - (mirror).
      const rollMag = 0.65 + 0.35 * hitEnv;
      const Lroll = rollMag * (isLeftHit ? 1 : 0.75);
      const Rroll = -rollMag * (!isLeftHit ? 1 : 0.75);

      // Wrist “flick” and yaw flourish on offbeats.
      const flourish = Math.sin((barBeat / 8) * Math.PI * 2 * 2);
      const wristYaw = 0.55 * flourish;
      const wristRoll = 0.22 * Math.sin(t * 6.2);

      // Small elbow punch on hit side.
      const elbowPunch = 0.22 * hitEnv;

      setLR('L', {
        j2: baseLift.j2 + groove * 0.85,
        j3: Lroll + groove2 * 0.25,
        j4: baseLift.j4 + elbowPunch * (isLeftHit ? 1 : 0.35) + groove * 0.4,
        j5: baseLift.j5 + groove2 * 0.22,
        j6: wristRoll * (isLeftHit ? 1 : 0.55),
        j7: wristYaw * (isLeftHit ? 0.85 : 0.55),
      });

      setLR('R', {
        // Mirror shoulder pitch sign for the right arm (see note above).
        j2: -baseLift.j2 - groove * 0.82,
        j3: Rroll - groove2 * 0.25,
        j4: baseLift.j4 + elbowPunch * (!isLeftHit ? 1 : 0.35) + groove * 0.35,
        j5: baseLift.j5 - groove2 * 0.22,
        j6: -wristRoll * (!isLeftHit ? 1 : 0.55),
        j7: -wristYaw * (!isLeftHit ? 0.85 : 0.55),
      });

      requestAnimationFrame(frame);
    }

    requestAnimationFrame(frame);
  }

  function runOceanWave() {
    cancelMotion();
    const token = animToken;

    const g = (side: 'left' | 'right', n: number) =>
      jointRegistry.get(`openarm_${side}_joint${n}`);

    const L = { j2: g('left', 2), j3: g('left', 3), j4: g('left', 4), j5: g('left', 5), j6: g('left', 6), j7: g('left', 7) };
    const R = { j2: g('right', 2), j3: g('right', 3), j4: g('right', 4), j5: g('right', 5), j6: g('right', 6), j7: g('right', 7) };
    if (
      !L.j2 || !L.j3 || !L.j4 || !L.j5 || !L.j6 || !L.j7 ||
      !R.j2 || !R.j3 || !R.j4 || !R.j5 || !R.j6 || !R.j7
    ) return;

    const startPose = {
      L: { j2: L.j2.getRadians(), j3: L.j3.getRadians(), j4: L.j4.getRadians(), j5: L.j5.getRadians(), j6: L.j6.getRadians(), j7: L.j7.getRadians() },
      R: { j2: R.j2.getRadians(), j3: R.j3.getRadians(), j4: R.j4.getRadians(), j5: R.j5.getRadians(), j6: R.j6.getRadians(), j7: R.j7.getRadians() },
    };

    const easeInOut = (x: number) => {
      const t = Math.min(1, Math.max(0, x));
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    };
    const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

    const t0 = performance.now();
    const liftMs = 700;
    const waveMs = 5200;
    const returnMs = 800;

    // Baseline “T-pose” (arms out). Signs here are tuned for the OpenArm URDF so
    // BOTH arms extend straight out horizontally (as in CAD / Blender viewport).
    const ready = {
      // T-pose calibration from you:
      // - Left shoulder pitch (J2) -90°  => -π/2
      // - Right shoulder pitch (J2) +90° => +π/2
      // Shoulder roll (J3) is mirrored: left +, right -.
      L: { j2: -Math.PI / 2, j3: 1.15, j4: 0.0, j5: 0.0, j6: 0.0, j7: 0.0 },
      R: { j2: Math.PI / 2, j3: -1.15, j4: 0.0, j5: 0.0, j6: 0.0, j7: 0.0 },
    };

    // Ocean wave params: right leads, left follows.
    const cycles = 2.25;
    const phaseLag = Math.PI * 0.95; // right -> left delay
    const ampShoulderPitch = 0.16;
    const ampShoulderRoll = 0.22;
    const ampElbow = 0.38;
    const ampWristPitch = 0.35;
    const ampWristYaw = 0.18;

    function setSide(
      side: 'left' | 'right',
      p: { j2: number; j3: number; j4: number; j5: number; j6: number; j7: number },
    ) {
      const ctl = side === 'left' ? L : R;
      ctl.j2!.setRadians(p.j2);
      ctl.j3!.setRadians(p.j3);
      ctl.j4!.setRadians(p.j4);
      ctl.j5!.setRadians(p.j5);
      ctl.j6!.setRadians(p.j6);
      ctl.j7!.setRadians(p.j7);
    }

    function frame(now: number) {
      if (token !== animToken) return;
      const dt = now - t0;

      if (dt < liftMs) {
        const t = easeInOut(dt / liftMs);
        // Move both arms into the T-pose.
        setSide('left', {
          j2: lerp(startPose.L.j2, ready.L.j2, t),
          j3: lerp(startPose.L.j3, ready.L.j3, t),
          j4: lerp(startPose.L.j4, ready.L.j4, t),
          j5: lerp(startPose.L.j5, ready.L.j5, t),
          j6: lerp(startPose.L.j6, ready.L.j6, t),
          j7: lerp(startPose.L.j7, ready.L.j7, t),
        });
        setSide('right', {
          j2: lerp(startPose.R.j2, ready.R.j2, t),
          j3: lerp(startPose.R.j3, ready.R.j3, t),
          j4: lerp(startPose.R.j4, ready.R.j4, t),
          j5: lerp(startPose.R.j5, ready.R.j5, t),
          j6: lerp(startPose.R.j6, ready.R.j6, t),
          j7: lerp(startPose.R.j7, ready.R.j7, t),
        });
        requestAnimationFrame(frame);
        return;
      }

      const wT = (dt - liftMs) / waveMs;
      if (wT < 1) {
        const t = easeInOut(wT);
        const basePhase = t * Math.PI * 2 * cycles;
        const phaseR = basePhase;
        const phaseL = basePhase - phaseLag;

        // Envelope to keep motion softer at start/end.
        const env = Math.sin(Math.min(1, t) * Math.PI);

        // Internal “down the arm” phase offsets so it feels like a wave.
        const s = (ph: number) => Math.sin(ph) * env;
        const sEl = (ph: number) => Math.sin(ph - 0.9) * env;
        const sWr = (ph: number) => Math.sin(ph - 1.7) * env;

        const rS = s(phaseR);
        const rE = sEl(phaseR);
        const rW = sWr(phaseR);

        const lS = s(phaseL);
        const lE = sEl(phaseL);
        const lW = sWr(phaseL);

        setSide('right', {
          j2: ready.R.j2 + ampShoulderPitch * rS,
          j3: ready.R.j3 + ampShoulderRoll * rS,
          j4: ready.R.j4 + ampElbow * rE,
          j5: ready.R.j5 + ampWristPitch * rW,
          j6: ready.R.j6,
          j7: ready.R.j7 - ampWristYaw * Math.sin(phaseR - 1.2) * env,
        });

        setSide('left', {
          j2: ready.L.j2 + ampShoulderPitch * lS,
          j3: ready.L.j3 - ampShoulderRoll * lS,
          j4: ready.L.j4 + ampElbow * lE,
          j5: ready.L.j5 + ampWristPitch * lW,
          j6: ready.L.j6,
          j7: ready.L.j7 + ampWristYaw * Math.sin(phaseL - 1.2) * env,
        });

        requestAnimationFrame(frame);
        return;
      }

      const rT = (dt - liftMs - waveMs) / returnMs;
      if (rT < 1) {
        const t = easeInOut(rT);
        setSide('left', {
          j2: lerp(ready.L.j2, startPose.L.j2, t),
          j3: lerp(ready.L.j3, startPose.L.j3, t),
          j4: lerp(ready.L.j4, startPose.L.j4, t),
          j5: lerp(ready.L.j5, startPose.L.j5, t),
          j6: lerp(ready.L.j6, startPose.L.j6, t),
          j7: lerp(ready.L.j7, startPose.L.j7, t),
        });
        setSide('right', {
          j2: lerp(ready.R.j2, startPose.R.j2, t),
          j3: lerp(ready.R.j3, startPose.R.j3, t),
          j4: lerp(ready.R.j4, startPose.R.j4, t),
          j5: lerp(ready.R.j5, startPose.R.j5, t),
          j6: lerp(ready.R.j6, startPose.R.j6, t),
          j7: lerp(ready.R.j7, startPose.R.j7, t),
        });
        requestAnimationFrame(frame);
        return;
      }

      // End: restore exact pose.
      setSide('left', startPose.L);
      setSide('right', startPose.R);
    }

    requestAnimationFrame(frame);
  }

  async function apiTry(path: string, init?: RequestInit) {
    try {
      const r = await fetch(path, { ...init, headers: { 'Content-Type': 'application/json', ...init?.headers } });
      return r.ok;
    } catch {
      return false;
    }
  }

  const actions = el('div', 'actions-bar');
  const btnRow = (
    labels: [string, string, () => void | Promise<void>][],
  ) => {
    for (const [label, title, fn] of labels) {
      const b = el('button', 'btn', label);
      b.type = 'button';
      b.title = title;
      b.addEventListener('click', () => {
        void fn();
      });
      actions.append(b);
    }
  };

  btnRow([
    ['Detect', 'Probe motors on CAN (needs /api on robot host)', () => apiTry('/api/detect', { method: 'POST' })],
    ['Init', 'Enable drivers / init sequence', () => apiTry('/api/init', { method: 'POST' })],
    ['Neutral', 'All arm joints → 0 rad', runNeutral],
    ['Wave', 'Demo motion (no hardware)', runWave],
    ['Ocean wave', 'Right-to-left arm wave emote', runOceanWave],
    ['Dance', 'Demo motion (no hardware)', runDance],
    ['Zero torque', 'MIT zero torque / release (UI: neutral pose)', runNeutral],
    ['Gravity', 'Gravity comp (needs MuJoCo / backend)', () => apiTry('/api/gravity', { method: 'POST' })],
  ]);

  panelScroll.append(actions);

  function resize() {
    const w = viewport.clientWidth;
    const h = viewport.clientHeight;
    camera.aspect = w / Math.max(h, 1);
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
  }

  resize();
  window.addEventListener('resize', resize);

  let robotRef: UrdfRobot | null = null;
  let fitCameraTries = 0;

  function frameCameraOnRobot(r: THREE.Object3D): void {
    r.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(r);
    if (box.isEmpty() && fitCameraTries < 40) {
      fitCameraTries += 1;
      requestAnimationFrame(() => frameCameraOnRobot(r));
      return;
    }
    if (box.isEmpty()) {
      console.warn('URDF: could not fit camera (no mesh bounds).');
      return;
    }

    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());

    controls.target.copy(center);

    const maxDim = Math.max(size.x, size.y, size.z, 0.35);
    camera.near = Math.max(maxDim / 400, 0.001);
    camera.far = Math.max(maxDim * 120, 50);
    camera.updateProjectionMatrix();

    const off = new THREE.Vector3(maxDim * 1.2, maxDim * 0.82, maxDim * 1.32);
    camera.position.copy(center).add(off);
    controls.update();
  }

  function finishAfterMeshesLoaded(): void {
    const r = robotRef;
    if (!r) return;

    frameCameraOnRobot(r);

    loaderOverlay.remove();
  }

  const loadingManager = new THREE.LoadingManager(finishAfterMeshesLoaded);

  const urdfLoader = new URDFLoader(loadingManager);
  urdfLoader.packages = {
    openarm_description: OPENARM_DESCRIPTION_BASE,
  };
  // CAD look: light clay material + crisp edge outlines.
  const CAD_BODY = new THREE.Color(0xd6dbe3);
  const CAD_EDGE = new THREE.Color(0x1b1f26);
  const CAD_EDGE_OPACITY = 0.22;
  // Higher threshold = fewer edges (hides triangulation, shows “hard” edges only).
  const CAD_EDGE_THRESHOLD_DEG = 78;

  function makeNeutralMatcap(size = 256): THREE.Texture {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      const t = new THREE.Texture();
      t.needsUpdate = true;
      return t;
    }

    // Simple studio matcap (neutral gray) — stable shading like Blender Solid viewport.
    const g = ctx.createRadialGradient(
      size * 0.38,
      size * 0.32,
      size * 0.05,
      size * 0.52,
      size * 0.56,
      size * 0.62,
    );
    g.addColorStop(0, '#ffffff');
    g.addColorStop(0.22, '#e9edf3');
    g.addColorStop(0.55, '#c8ced8');
    g.addColorStop(1, '#9aa3b1');

    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return tex;
  }

  const MATCAP = makeNeutralMatcap();

  const makeCadMaterial = () =>
    new THREE.MeshMatcapMaterial({
      color: CAD_BODY.clone(),
      matcap: MATCAP,
      flatShading: false,
      vertexColors: false,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    });

  function smoothAndWeldGeometry(mesh: THREE.Mesh) {
    const geom = mesh.geometry;
    // Avoid reprocessing shared geometries (Collada reuses them).
    if ((geom as any).userData?.__cadProcessed) return;
    (geom as any).userData = { ...(geom as any).userData, __cadProcessed: true };

    // Remove vertex-color paint masks (these cause binary #000/#fff look).
    if (geom.attributes?.color) {
      geom.deleteAttribute('color');
    }

    // Weld vertices so normals can be smooth (otherwise each triangle shades independently).
    const merged = mergeVertices(geom, 1e-4);
    merged.computeVertexNormals();
    mesh.geometry = merged;
  }

  function ensureCadEdges(mesh: THREE.Mesh) {
    const existing = mesh.getObjectByName('cadEdges');
    if (existing) return;
    const threshold = (CAD_EDGE_THRESHOLD_DEG * Math.PI) / 180;
    const geom = new THREE.EdgesGeometry(mesh.geometry, threshold);
    const mat = new THREE.LineBasicMaterial({
      color: CAD_EDGE,
      transparent: true,
      opacity: CAD_EDGE_OPACITY,
      depthTest: true,
    });
    const lines = new THREE.LineSegments(geom, mat);
    lines.name = 'cadEdges';
    lines.renderOrder = 10;
    mesh.add(lines);
  }

  function applyCadStyle(rootObj: THREE.Object3D) {
    rootObj.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) return;
      node.castShadow = false;
      node.receiveShadow = false;
      smoothAndWeldGeometry(node);
      if (Array.isArray(node.material)) {
        node.material.forEach((m) => m.dispose());
        node.material = node.material.map(() => makeCadMaterial());
      } else {
        node.material.dispose();
        node.material = makeCadMaterial();
      }
      ensureCadEdges(node);
    });
  }
  urdfLoader.loadMeshCb = (
    path: string,
    manager: THREE.LoadingManager,
    done: (obj: THREE.Object3D, err?: Error) => void,
  ) => {
    const applyAndDone = (rootObj: THREE.Object3D) => {
      applyCadStyle(rootObj);
      done(rootObj);
    };

    if (/\.stl$/i.test(path)) {
      const stlLoader = new STLLoader(manager);
      stlLoader.load(
        path,
        (geom) => {
          const mesh = new THREE.Mesh(geom, makeCadMaterial());
          applyAndDone(mesh);
        },
        undefined,
        (err) => done(new THREE.Object3D(), err as Error),
      );
      return;
    }

    if (/\.dae$/i.test(path)) {
      const daeLoader = new ColladaLoader(manager);
      daeLoader.load(
        path,
        (dae) => {
          if (!dae) {
            done(new THREE.Object3D(), new Error(`Failed to parse DAE: ${path}`));
            return;
          }
          applyAndDone(dae.scene);
        },
        undefined,
        (err) => done(new THREE.Object3D(), err as Error),
      );
      return;
    }

    done(new THREE.Object3D(), new Error(`Unsupported mesh format: ${path}`));
  };

  urdfLoader.load(
    '/openarm_bimanual.urdf',
    (robot) => {
      const r = robot as UrdfRobot;
      robotRef = r;

      r.rotation.x = -Math.PI / 2;
      scene.add(r);

      buildJointUi(panelScroll, r, jointRegistry, jointUi, armJointNames, highlightJoint, selectJoint);
    },
    undefined,
    (err) => {
      loaderOverlay.textContent = err instanceof Error ? err.message : 'Load failed.';
      console.error(err);
    },
  );

  function tick() {
    requestAnimationFrame(tick);
    controls.update();
    renderer.render(scene, camera);
  }
  tick();
}

function buildJointUi(
  container: HTMLElement,
  robot: UrdfRobot,
  registry: Map<string, JointControl>,
  jointUi: Map<string, JointUiRefs>,
  armJointNamesOut: string[],
  onHoverJoint: (jointName: string | null) => void,
  onSelectJoint: (jointName: string | null) => void,
): void {
  const jointNames = Object.keys(robot.joints).sort();

  const armRevolute = jointNames.filter(
    (n) =>
      /openarm_(left|right)_joint[1-7]$/.test(n) &&
      robot.joints[n]?.jointType === 'revolute',
  );

  const fingerPrismatic = jointNames.filter(
    (n) =>
      /openarm_(left|right)_finger_joint[12]$/.test(n) &&
      robot.joints[n]?.jointType === 'prismatic',
  );

  armJointNamesOut.length = 0;
  armJointNamesOut.push(...armRevolute);

  function armSideLabel(prefix: 'left' | 'right'): string {
    return prefix === 'left' ? 'Left arm' : 'Right arm';
  }

  for (const side of ['left', 'right'] as const) {
    const secTitle = el('div', 'section-title', armSideLabel(side));
    container.append(secTitle);

    const sideJoints = armRevolute.filter((n) => n.includes(`openarm_${side}_`));
    sideJoints.sort((a, b) => {
      const ia = parseInt(a.match(/joint(\d+)/)?.[1] ?? '0', 10);
      const ib = parseInt(b.match(/joint(\d+)/)?.[1] ?? '0', 10);
      return ia - ib;
    });

    for (const name of sideJoints) {
      const idx = parseInt(name.match(/joint(\d+)/)?.[1] ?? '1', 10);
      const joint = robot.joints[name];
      const lower = joint.limit.lower;
      const upper = joint.limit.upper;

      const card = el('div', 'joint-card');
      jointUi.set(name, { card, input: null as unknown as HTMLInputElement });
      card.addEventListener('mouseenter', () => onHoverJoint(name));
      card.addEventListener('mouseleave', () => onHoverJoint(null));
      card.addEventListener('focusin', () => onHoverJoint(name));
      card.addEventListener('focusout', () => onHoverJoint(null));
      card.addEventListener('click', () => onSelectJoint(name));
      const rowTop = el('div', 'row-top');
      const motor = el('span', 'motor', `${side === 'left' ? 'L' : 'R'} · Motor J${idx}`);
      const role = el('span', 'role', ARM_ROLE[idx] ?? `Joint ${idx}`);
      rowTop.append(motor, role);
      card.append(rowTop);

      const sliderRow = el('div', 'slider-row');
      const input = document.createElement('input');
      input.type = 'range';
      input.min = String(lower);
      input.max = String(upper);
      input.step = '0.002';
      input.value = String(joint.jointValue[0] ?? 0);

      const readout = el('div', 'readout');

      function updateReadout(v: number) {
        const deg = (v * 180) / Math.PI;
        readout.textContent = `${v.toFixed(4)} rad · ${deg.toFixed(1)}°`;
      }

      function setRadians(rad: number) {
        const v = Math.min(upper, Math.max(lower, rad));
        input.value = String(v);
        robot.setJointValue(name, v);
        updateReadout(v);
      }

      registry.set(name, {
        setRadians,
        getRadians: () => parseFloat(input.value),
      });

      updateReadout(parseFloat(input.value));

      // finalize refs now that input exists
      jointUi.set(name, { card, input });
      input.addEventListener('input', () => {
        setRadians(parseFloat(input.value));
      });
      input.addEventListener('mouseenter', () => onHoverJoint(name));
      input.addEventListener('mouseleave', () => onHoverJoint(null));
      input.addEventListener('focus', () => onSelectJoint(name));

      sliderRow.append(input, readout);
      card.append(sliderRow);
      container.append(card);

      robot.setJointValue(name, parseFloat(input.value));
    }
  }

  if (fingerPrismatic.length) {
    const gripTitle = el('div', 'section-title', 'Gripper');
    container.append(gripTitle);

    fingerPrismatic.sort();
    for (const name of fingerPrismatic) {
      const joint = robot.joints[name];
      const lower = joint.limit.lower;
      const upper = joint.limit.upper;

      const card = el('div', 'joint-card');
      jointUi.set(name, { card, input: null as unknown as HTMLInputElement });
      card.addEventListener('mouseenter', () => onHoverJoint(name));
      card.addEventListener('mouseleave', () => onHoverJoint(null));
      card.addEventListener('click', () => onSelectJoint(name));
      const rowTop = el('div', 'row-top');
      const sideLab = name.includes('_left_') ? 'L' : 'R';
      const fingerLab = name.includes('finger_joint1') ? 'Finger 1' : 'Finger 2';
      const motor = el('span', 'motor', `${sideLab} · ${fingerLab}`);
      rowTop.append(motor);
      card.append(rowTop);

      const sliderRow = el('div', 'slider-row');
      const input = document.createElement('input');
      input.type = 'range';
      input.min = String(lower);
      input.max = String(upper);
      input.step = String((upper - lower) / 200 || 0.001);
      input.value = String(joint.jointValue[0] ?? 0);

      const readout = el('div', 'readout');
      function upd(v: number) {
        readout.textContent = `${v.toFixed(5)} m`;
      }
      upd(parseFloat(input.value));

      jointUi.set(name, { card, input });
      input.addEventListener('input', () => {
        const v = parseFloat(input.value);
        robot.setJointValue(name, v);
        upd(v);
      });
      input.addEventListener('mouseenter', () => onHoverJoint(name));
      input.addEventListener('mouseleave', () => onHoverJoint(null));
      input.addEventListener('focus', () => onSelectJoint(name));

      sliderRow.append(input, readout);
      card.append(sliderRow);
      container.append(card);

      robot.setJointValue(name, parseFloat(input.value));
    }
  }
}

const app = document.querySelector<HTMLDivElement>('#app');
if (app) mountApp(app);
