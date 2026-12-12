<script lang="ts">
import { onMount, onDestroy } from "svelte";
import { get, type Writable } from "svelte/store";
import * as THREE from "three";
import type { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { EnvSnapshot, RuntimeReplica } from "@xln/core/node/api/public/runtime-module";
import { panelBridge } from "../../utils/panelBridge";
import { PerformanceMonitor, type PerfMetrics } from "../../utils/perfMonitor";
import { getXLN, entityPositions } from "#lib/stores/xlnStore.ts";
import { requireTokenDecimals } from "#lib/components/Entity/token-metadata.ts";
import Graph3DViewport from "../../components/Graph3DViewport.svelte";
import { compareStableText } from "#lib/utils/stableSort.ts";
  import { activeRuntimeId, runtimeOperations, runtimes, type Runtime } from "#lib/stores/runtimeStore.ts";
import { runtimeControllerHandle } from "#lib/stores/runtimeControllerStore.ts";
import { runtimeView } from "#lib/stores/runtimeViewStore.ts";
import { runtimeGraphLiveFrameCache, watchRuntimeGraphFrameCache } from "#lib/network3d/runtimeGraphFrameCache.ts";
import { runtimeGraphCanonicity, runtimeGraphControlOperations, runtimeGraphScope } from "#lib/stores/network/runtimeGraphControlStore.ts";
import { beginGraphGesture, emptyGraphGestureState, endGraphGesture, type GraphGestureOutcome } from "#lib/network3d/graphSelectionGesture.ts";
import { ImmersiveWalletSurface } from "#lib/network3d/ImmersiveWalletSurface.ts";
import { registerDebugSurface } from "#lib/utils/runtime/debugSurface.ts";
import { networkMachineRuntime, networkMachineRuntimeOperations } from "#lib/stores/network/networkMachineRuntimeStore.ts";
import { networkMachineDemo, networkMachinePresentation } from "#lib/stores/network/networkMachineDemoStore.ts";
import { fetchDemoNetworkTrail } from "#lib/network3d/timeline/networkTimelineSource.ts";
import { DEMO_STORY, demoChapterHref } from "#lib/network3d/timeline/demoStory.ts";
import { activeNetworkMachineCue } from "#lib/network3d/networkMachine.ts";
import { deriveNetworkStepMotion, type NetworkStepMotion } from "#lib/network3d/timeline/networkStepMotion.ts";
import { canonicalAccountId, resolveNetworkCueFocus, type NetworkCueFocus } from "#lib/network3d/timeline/networkCueFocus.ts";
import { mergeRuntimeGraphProjections, requireActionableGraphNodeRuntimeId, type MergedRuntimeGraph, type RuntimeGraphCanonicity, type RuntimeGraphProjection } from "#lib/network3d/runtimeGraphProjection.ts";
import { materializeRuntimeGraphReplicas } from "#lib/network3d/runtimeGraphRender.ts";
import { connectedRuntimeGraphEntityIds, resolveRuntimeGraphLayout, type RuntimeGraphLayoutCache } from "#lib/network3d/runtimeGraphLayout.ts";
import { readGraphPositionOverrides, writeGraphPositionOverride } from "#lib/network3d/graphPositionOverrides.ts";
import {
  buildGraphAvailableRoutes,
  formatGraphDualConnectionAccountInfoFromReplicas,
  formatGraphEntityBalanceInfo,
  formatGraphEntityShortNameFromReplicas,
  findGraphReplicaByEntityId,
  formatGraphReserveBadge,
  getGraphEntityNameFromGossip,
  getGraphEntityFlag,
  getGraphSignerIdForEntity,
  graphEntityHasReserves,
  graphReserveValue,
  type GraphPaymentRoute,
  type GraphReplicaLike,
} from "./graph3d-helpers";
import { buildBirdViewSettings, graphRenderQualityFor, readBirdViewSettings, writeBirdViewSettings, type BirdViewSettings } from "./graph3d-settings";
import { createGraphRenderer, detachGraphObject3D, disposeGraphObject3D, getGraphThemeColors, type GraphRenderer } from "./graph3d-renderer";
import {
  buildGraphAccountVisuals,
  buildGraphConnection,
  createEntityLabel,
  createGraphEntityNode,
  createGraphGrid,
  createGraphJMachine,
  createJMachineLabelTexture,
  keepJMachineLabelBeside,
  createMempoolIndicator,
  createMempoolTxCube,
  deriveGraphEntry,
  getAccountTokenDelta,
  graphAccountMempoolCount,
  positionEntityLabel,
  positionMempoolIndicator,
  buildSimpleRadialLayout,
  type EntityLabelContent,
} from "./graph3d-visuals";
import type { GraphConnectionData, GraphEntityData, GraphEntityProfile, GraphFrameActivity, GraphRendererMode, GraphXLNRuntime } from "./graph3d-types";
import { advanceMotionEffect, createMotionBlock, motionEffectObjects, type MotionAnchor, type MotionEffect, type MotionEndpoint } from "./presentation/graph3d-motion";
import { advanceCameraTween, currentCameraShot, frameGraphPoints, presentationViewDirection, shotFromCameraCue, type CameraShot, type CameraTween } from "./presentation/graph3d-director";
import { buildGraphDebtVisuals } from "./presentation/graph3d-debts";
import { computeStageScaleRuler, interpolateGraphReplicas, type StageScaleRuler } from "./presentation/graph3d-tween";
import { setGraphObjectDimmed } from "./graph3d-focus";
import { buildRuntimeGraphProjections } from "./graph3d-runtime-projections";
import { collectGraphTokenIds, getGraphEntitySizeForToken } from "./graph3d-actions";
import { interactiveCapacityScale, presentationCapacityScale as presentationCapacityScaleFor, stageBarRadiusScale, stageLabelScale, stageUnit } from "./graph3d-stage";
import type { AccountAnnotationContext } from "#lib/network3d/timeline/accountAnnotation.ts";
import { formatStageAmount, formatStageChange, rcpanAccountsFromReplicas, reservesByEntity, type RcpanAccountView } from "#lib/network3d/timeline/presentationStage.ts";
export let runtimeFrameEnv: Writable<RuntimeReplica | null>;
export let runtimeFrameHistory: Writable<EnvSnapshot[]>;
export let runtimeFrameTimeIndex: Writable<number>;
export let graphInitSignal: Writable<boolean> | undefined = undefined;
/** Presentation stage: projector-quality renderer, narrated camera, no persisted view state. */
export let presentMode = false;
$: initEnabled = graphInitSignal ? $graphInitSignal : true;
$: env = (() => {
  const timeIdx = $runtimeFrameTimeIndex;
  const historyFrames = $runtimeFrameHistory;
  if (timeIdx >= 0 && historyFrames && historyFrames.length > 0) {
    const idx = Math.min(timeIdx, historyFrames.length - 1);
    return historyFrames[idx]; // Historical frame
  }
  return $runtimeFrameEnv; // Live state
})();
let graphPositionOverrides = readGraphPositionOverrides(typeof localStorage === "undefined" ? null : localStorage);
let graphProjections: RuntimeGraphProjection[] = [];
let graphProjectionError = "";
let mergedRuntimeGraph: MergedRuntimeGraph = mergeRuntimeGraphProjections([], $runtimeGraphCanonicity);
let graphReplicaProjection = new Map<string, GraphReplicaLike>();
let autoFittedGraphSignature = "";
let forceLayoutCache: RuntimeGraphLayoutCache | null = null;
$: graphProjections = buildRuntimeGraphProjections({
  runtimeMap: $runtimes,
  activeRuntimeId: $activeRuntimeId,
  controllerRuntimeId: $runtimeControllerHandle.runtimeId,
  scope: $runtimeGraphScope,
  networkState: $networkMachineRuntime,
  liveRemoteFrames: $runtimeGraphLiveFrameCache,
  currentEnv: env ?? null,
});
$: if ($runtimeGraphScope !== "merged" && !graphProjections.some((item) => item.source.runtimeId === $runtimeGraphScope)) {
  runtimeGraphControlOperations.setScope("merged");
}
$: mergedRuntimeGraph = mergeRuntimeGraphProjections(graphProjections, $runtimeGraphCanonicity, $runtimeGraphScope);
$: graphReplicaProjection = materializeRuntimeGraphReplicas(mergedRuntimeGraph);
$: graphRuntimeOptions = [
  { value: "merged", label: `Merged (${graphProjections.length})` },
  ...graphProjections.map((projection) => ({
    value: projection.source.runtimeId,
    label: `${projection.source.label} · ${projection.source.adapterKind}`,
  })),
];
$: graphDesyncCount = mergedRuntimeGraph.nodes.filter((node) => node.desynchronized).length + mergedRuntimeGraph.accounts.filter((account) => account.desynchronized).length + mergedRuntimeGraph.jMachines.filter((machine) => machine.desynchronized).length;
$: activeJurisdictionName = mergedRuntimeGraph.jMachines[0]?.selected.name ?? null;
$: jurisdictionsData = mergedRuntimeGraph.jMachines.map((projection) => {
  const jr = projection.selected.machine && typeof projection.selected.machine === 'object'
    ? projection.selected.machine as { mempool?: unknown[] }
    : null;
  return {
    name: projection.selected.name,
    jMachine: {
      // Graph-frame replays carry no J replica position; float the machine over the network.
      position: projection.selected.position || { x: 0, y: 55, z: 0 },
      capacity: 3,
      // Only a materialized J replica knows its block height; a graph frame's is the R-frame.
      jHeight: projection.selected.machine ? Number(projection.selected.height || 0) : 0,
      mempool: jr?.mempool || [],
      provenance: projection.provenance,
    },
  };
});
let stepTweenInterp: Map<string, GraphReplicaLike> | null = null;
let stepTweenCommitted: Map<string, GraphReplicaLike> | null = null;
let stepTweenFrom: Map<string, GraphReplicaLike> | null = null;
let stepTweenStartMs = 0;
let prevSelectedStepIdx = -1;
let stageScaleRuler: StageScaleRuler | null = null;
function getTimeAwareReplicas(): Map<string, GraphReplicaLike> {
  return stepTweenInterp ?? graphReplicaProjection;
}
/** Replica keys are `entityId:signerId`. Single lookup used by every graph consumer. */
function findReplicaForEntity(entityId: string, replicas: Map<string, GraphReplicaLike> = getTimeAwareReplicas()): GraphReplicaLike | null {
  return findGraphReplicaByEntityId(replicas, entityId);
}
/** Detach + free a graph child. Bars/boxes live in graphWorld, so removal must target it. */
function detachFromGraphWorld(child: THREE.Object3D | null | undefined): void {
  detachGraphObject3D(graphWorld, child);
}
function detachConnectionVisuals(connection: GraphConnectionData): void {
  detachFromGraphWorld(connection.line);
  detachFromGraphWorld(connection.progressBars);
  for (const box of connection.mempoolBoxes) detachFromGraphWorld(box);
}
let debtVisuals: THREE.Group[] = [];
function clearDebtVisuals(): void {
  for (const group of debtVisuals) detachFromGraphWorld(group);
  debtVisuals = [];
}
function detachEntityVisuals(entity: GraphEntityData): void {
  detachFromGraphWorld(entity.mesh); // label + rings are children of the mesh
}
let XLN: GraphXLNRuntime | null = null;
const debug = {
  warn: (...args: unknown[]) => console.warn("[Graph3D]", ...args),
  error: (...args: unknown[]) => console.error("[Graph3D]", ...args),
};
const reportGraphInitError = (error: unknown) => {
  debug.error("Graph initialization failed:", error);
};
const settingNumber = (value: unknown, key: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`GRAPH_SETTING_NUMBER_INVALID:${key}`);
  return value;
};
const settingBoolean = (value: unknown, key: string): boolean => {
  if (typeof value !== 'boolean') throw new Error(`GRAPH_SETTING_BOOLEAN_INVALID:${key}`);
  return value;
};
const settingVector = (value: unknown, key: string): { x: number; y: number; z: number } => {
  if (!value || typeof value !== 'object') throw new Error(`GRAPH_SETTING_VECTOR_INVALID:${key}`);
  const record = value as Record<string, unknown>;
  return {
    x: settingNumber(record['x'], `${key}.x`),
    y: settingNumber(record['y'], `${key}.y`),
    z: settingNumber(record['z'], `${key}.z`),
  };
};
const settings = { theme: "dark", portfolioScale: 5000, dollarsPerPx: 30000 };
let OrbitControlsConstructor: typeof OrbitControls;
let container: HTMLDivElement;
let scene: THREE.Scene;
let graphWorld: THREE.Group;
let camera: THREE.PerspectiveCamera;
let renderer: GraphRenderer;
let controls: OrbitControls;
let raycaster: THREE.Raycaster;
let mouse: THREE.Vector2;
let entityMeshMap = new Map<string, THREE.Object3D | undefined>();
let jMachines: Map<string, THREE.Group> = new Map(); // jurisdiction name → J-Machine mesh
/** Read on use: `jMachines` is mutated in place, which a reactive declaration would not see. */
function activeJMachine(): THREE.Group | null {
  return activeJurisdictionName ? jMachines.get(activeJurisdictionName) ?? null : null;
}
let jMachineTxBoxes: (THREE.Group | THREE.Mesh)[] = []; // Yellow tx cubes inside J-Machine (current mempool)
let broadcastEnabled = true;
let entities: GraphEntityData[] = [];
let connections: GraphConnectionData[] = [];
/** Transient payment motion of the current step. One source: `currentStepMotion()`. */
let motionEffects: MotionEffect[] = [];
let lastPlayedMotionKey = "";
/** Live mode diffs each newly projected network against the one it replaces. */
let liveMotionBaseline: { signature: string; projections: RuntimeGraphProjection[] } | null = null;
let graphFocus: NetworkCueFocus | null = null;
let appliedFocusKey = "";
let directedCueId: string | null = null;
let cameraTween: CameraTween | null = null;
let currentFrameActivity: GraphFrameActivity = {
  activeEntities: new Set(),
  incomingFlows: new Map(),
  outgoingFlows: new Map(),
};
let animationId: number | null;
let hoveredObject: THREE.Object3D | null = null;
function resetHoveredObjectHighlight(target: THREE.Object3D): void {
  if (!(target instanceof THREE.Mesh) && !(target instanceof THREE.Line)) return;
  const material = target.material;
  if (material instanceof THREE.MeshLambertMaterial) material.emissive.setHex(0x002200);
  else if (material instanceof THREE.LineDashedMaterial) material.color.setHex(0x00ff44);
}
let tooltip = { visible: false, x: 0, y: 0, content: "" };
let dualTooltip = {
  visible: false,
  x: 0,
  y: 0,
  leftContent: "",
  rightContent: "",
  leftEntity: "",
  rightEntity: "",
};
let draggedEntity: GraphEntityData | null = null;
let dragPlane: THREE.Plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0); // Plane for 3D dragging
let dragOffset: THREE.Vector3 = new THREE.Vector3();
let isDragging: boolean = false;
let hasMoved: boolean = false; // Track if actual movement occurred during drag
let justDragged: boolean = false; // Flag to prevent click after drag
let selectedGraphEntityId = "";
let selectedConnectionPair: [string, string] | null = null;
let showAllRcpanInspector = false;
let activeDemoTrail = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("trail")?.trim() || "" : "";
let graphGestureState = emptyGraphGestureState();
let immersiveWalletSurface: ImmersiveWalletSurface | null = null;
function loadBirdViewSettings(): BirdViewSettings {
  return readBirdViewSettings(typeof localStorage === "undefined" ? null : localStorage);
}
function saveBirdViewSettings(wasOpened: boolean = true) {
  if (presentMode) return; // A presentation never rewrites the operator's saved view.
  const nextSettings = buildBirdViewSettings({
    barsMode,
    selectedTokenId,
    viewMode,
    entityMode,
    wasLastOpened: wasOpened,
    rotationX,
    rotationY,
    rotationZ,
    camera:
      camera && controls
        ? {
            position: { x: camera.position.x, y: camera.position.y, z: camera.position.z },
            target: { x: controls.target.x, y: controls.target.y, z: controls.target.z },
            zoom: camera.zoom,
          }
        : undefined,
  });
  writeBirdViewSettings(typeof localStorage === "undefined" ? null : localStorage, nextSettings);
}
function saveEntityPositionOverride(entity: GraphEntityData) {
  try {
    graphPositionOverrides = writeGraphPositionOverride(typeof localStorage === "undefined" ? null : localStorage, entity.id, { x: entity.position.x, y: entity.position.y, z: entity.position.z });
  } catch (err) {
    debug.warn("Failed to save entity position override:", err);
  }
}
async function selectGraphRuntimeScope(nextScope: string): Promise<void> {
  const normalized = runtimeGraphControlOperations.setScope(nextScope);
  if (normalized !== "merged" && $runtimes.has(normalized)) {
    await runtimeOperations.selectRuntime(normalized);
  }
  if (scene) {
    clearNetwork();
    updateNetworkData();
  }
}
function selectGraphCanonicity(nextPolicy: RuntimeGraphCanonicity): void {
  runtimeGraphControlOperations.setCanonicity(nextPolicy);
  if (scene) {
    clearNetwork();
    updateNetworkData();
  }
}
const savedSettings = loadBirdViewSettings();
let barsMode: "close" | "spread" = savedSettings.barsMode;
let selectedTokenId = savedSettings.selectedTokenId;
let viewMode: "2d" | "3d" = savedSettings.viewMode;
let entityMode: "sphere" | "identicon" = savedSettings.entityMode;
let rotationX: number = savedSettings.rotationX; // 0-10000 (0 = stopped, 10000 = fast)
let rotationY: number = savedSettings.rotationY; // 0-10000 (0 = stopped, 10000 = fast)
let rotationZ: number = savedSettings.rotationZ; // 0-10000 (0 = stopped, 10000 = fast)
let availableTokens: number[] = []; // Will be populated from actual token data
let rendererMode: GraphRendererMode = "webgl";
let labelScale: number = 2.0;
let entitySizeMultiplier: number = presentMode ? 1.4 : 1.0;
/** Presentation: sizes follow the network's span (see graph3d-stage). 1 outside presentation. */
let stageScale = 1;
/** Presentation: one dollar scale for bars in every part (see graph3d-stage). */
let presentationCapacityScale: Map<number, number> | null = null;
let forceLayoutEnabled: boolean = true;
let gridSize: number = 2000;
let gridDivisions: number = 3;
// Deep obsidian stage so floating Liquid Glass cards refract subtle depth.
const PRESENTATION_BACKGROUND = 0x03050a;
let showGrid: boolean = false;
let gridOpacity: number = presentMode ? 0.14 : 0.22;
let gridColor: string = "#1e324a"; // Quiet hairline grid on OLED dark stage
let autoRotate: boolean = false;
let autoRotateSpeed: number = 0.5; // RPM
let showFpsOverlay: boolean = false; // Controlled by settings
let cameraTarget: { x: number; y: number; z: number } = { x: 0, y: 0, z: 0 };
let gridHelper: THREE.GridHelper | null = null;
let resizeDebounceTimer: number | null = null;
let gridPulseIntensity: number = 0; // 0-1, animates on J-Machine broadcasts
function getTokenSymbol(tokenId: number): string {
  const tokenInfo = XLN?.getTokenInfo?.(tokenId);
  return tokenInfo?.symbol || `TKN${tokenId}`;
}
function getTokenDecimals(tokenId: number): number {
  return requireTokenDecimals(XLN?.getTokenInfo?.(tokenId)?.decimals, `token:${tokenId}`);
}
let paymentFrom: string = "";
let paymentTo: string = "";
$: if (entities.length >= 2 && !paymentFrom && !paymentTo) {
  const firstEntity = entities[0];
  const secondEntity = entities[1];
  if (firstEntity && secondEntity) {
    paymentFrom = firstEntity.id;
    paymentTo = secondEntity.id;
  }
}
$: if (paymentFrom && paymentTo && paymentFrom !== paymentTo) {
  calculateAvailableRoutes(paymentFrom, paymentTo);
} else {
  availableRoutes = [];
  selectedRouteIndex = 0;
}
$: if (availableRoutes.length > 0 && selectedRouteIndex >= 0) {
  highlightRoutePath(availableRoutes[selectedRouteIndex]);
} else {
  clearRouteHighlight();
}
$: if (scene && (settings.theme || presentMode)) {
  scene.background = new THREE.Color(PRESENTATION_BACKGROUND);
}
$: if (scene && jurisdictionsData) {
  const jurisdictionsArray = jurisdictionsData;
  const currentJurisdictionNames = new Set(jurisdictionsArray.map((x) => x.name));
  for (const [name, mesh] of jMachines.entries()) {
    if (!currentJurisdictionNames.has(name)) {
      graphWorld.remove(mesh);
      jMachines.delete(name);
    }
  }
  jurisdictionsArray.forEach((jurisdiction) => {
    if (!jMachines.has(jurisdiction.name)) {
      // Presentation frames the network tightly; a smaller J-machine keeps the banks the subject.
      const jMachineGroup = createGraphJMachine(8, jurisdiction.jMachine.position, jurisdiction.name, jurisdiction.jMachine.jHeight, presentMode ? "right" : "below");
      jMachineGroup.scale.setScalar(stageScale);
      graphWorld.add(jMachineGroup);
      jMachines.set(jurisdiction.name, jMachineGroup);
    }
  });
  jurisdictionsArray.forEach((jurisdiction) => {
    const jMachineGroup = jMachines.get(jurisdiction.name);
    if (jMachineGroup) {
      const label = jMachineGroup.children.find((child) => child instanceof THREE.Sprite) as THREE.Sprite | undefined;
      if (label && label.material && label.material.map) {
        label.material.map.dispose();
        label.material.map = createJMachineLabelTexture(jurisdiction.name, jurisdiction.jMachine.jHeight, jMachineGroup.userData["labelPlacement"]);
        label.material.needsUpdate = true;
      }
    }
  });
  const activeJurisdiction = jurisdictionsArray.find((x) => x.name === activeJurisdictionName);
  const activeJMachine = activeJurisdiction ? jMachines.get(activeJurisdiction.name) : undefined;
  if (activeJurisdiction && activeJMachine) {
    // Mempool cubes are state: what the jurisdiction holds right now. Blocks and broadcasts
    // are motion and come from the step source (playStepMotion), never from history scans.
    jMachineTxBoxes.forEach((cube) => {
      activeJMachine.remove(cube);
      disposeGraphObject3D(cube);
    });
    jMachineTxBoxes = [];
    const nextBlockHeight = Number(activeJurisdiction.jMachine.jHeight || 0) + 1;
    (activeJurisdiction.jMachine.mempool || []).forEach((tx, txIndex: number) => {
      const txCube = createMempoolTxCube(txIndex, getTokenDecimals, tx, nextBlockHeight);
      activeJMachine.add(txCube);
      jMachineTxBoxes.push(txCube);
    });
  }
}
$: if (entities.length > 0) {
  entities.forEach((entity) => {
    entityMeshMap.set(entity.id, entity.mesh);
  });
}
let isVRSupported: boolean = false;
let isVRActive: boolean = false;
let availableRoutes: GraphPaymentRoute[] = [];
let selectedRouteIndex: number = 0;
let graphInitialized = false;
async function initAndSetup() {
  if (graphInitialized) return;
  graphInitialized = true;
  try {
    XLN = await getXLN();
  } catch (err) {
    console.error("[Graph3D] Failed to load XLN runtime:", err);
  }
  if (navigator.xr) {
    try {
      const vrSupported = await navigator.xr.isSessionSupported("immersive-vr");
      isVRSupported = vrSupported === true;
    } catch (err) {
      isVRSupported = false;
    }
  } else {
    isVRSupported = false;
  }
  await initThreeJS();
  // Store updates that arrived while the scene was being built were skipped (no scene yet);
  // a presentation that opened on its first step would otherwise stay empty until the next.
  updateNetworkData();
  animate();
}
$: if (initEnabled && !graphInitialized) {
  initAndSetup().catch(reportGraphInitError);
}
onMount(() => {
  if (initEnabled) {
    initAndSetup().catch(reportGraphInitError);
  }
  const handleVRToggle = () => {
    if (isVRActive) {
      exitVR();
    } else {
      enterVR();
    }
  };
  panelBridge.on("vr:toggle", handleVRToggle);
  const handleBroadcastToggle = (event: { enabled: boolean }) => {
    broadcastEnabled = event.enabled;
  };
  panelBridge.on("broadcast:toggle", handleBroadcastToggle);
  const handleSettingsUpdate = (event: { key: string; value: unknown }) => {
    const { key, value } = event;
    if (key === "gridSize") gridSize = settingNumber(value, key);
    else if (key === "gridDivisions") gridDivisions = settingNumber(value, key);
    else if (key === "gridOpacity") gridOpacity = settingNumber(value, key);
    else if (key === "gridColor") {
      if (typeof value !== 'string') throw new Error('GRAPH_SETTING_STRING_INVALID:gridColor');
      gridColor = value;
    }
    else if (key === "cameraTarget") {
      cameraTarget = settingVector(value, key);
      if (controls) {
        controls.target.set(cameraTarget.x, cameraTarget.y, cameraTarget.z);
        controls.update();
      }
    } else if (key === "entityLabelScale") {
      labelScale = settingNumber(value, key);
      lastLabelUpdateTimeIndex = Number.NaN;
    } else if (key === "entitySizeMultiplier") {
      entitySizeMultiplier = settingNumber(value, key);
      lastLabelUpdateTimeIndex = Number.NaN;
    } else if (key === "rendererMode") {
      if (value !== 'webgl' && value !== 'webgpu') throw new Error('GRAPH_SETTING_RENDERER_INVALID');
      rendererMode = value;
    }
    else if (key === "forceLayoutEnabled") forceLayoutEnabled = settingBoolean(value, key);
    else if (key === "autoRotate") autoRotate = settingBoolean(value, key);
    else if (key === "autoRotateSpeed") autoRotateSpeed = settingNumber(value, key);
    else if (key === "showFpsOverlay") showFpsOverlay = settingBoolean(value, key);
    if (["gridSize", "gridDivisions", "gridOpacity", "gridColor"].includes(key)) {
      showGrid = gridOpacity > 0.01;
      recreateGrid();
    }
  };
  const handleSettingsReset = () => {
    gridSize = 2000;
    gridDivisions = 3;
    gridOpacity = 0.22;
    gridColor = "#1e324a";
    showGrid = false;
    cameraTarget = { x: 0, y: 0, z: 0 };
    labelScale = 2.0;
    entitySizeMultiplier = 1.0;
    lastLabelUpdateTimeIndex = Number.NaN;
    rendererMode = "webgl";
    forceLayoutEnabled = true;
    if (controls) {
      controls.target.set(0, 0, 0);
      controls.update();
    }
    recreateGrid();
  };
  const handleCameraFocus = (event: { target: { x: number; y: number; z: number } }) => {
    const { target } = event;
    if (controls) {
      cameraTarget = target;
      controls.target.set(target.x, target.y, target.z);
      controls.update();
    }
  };
  const handleCameraRestore = (event: { position: { x: number; y: number; z: number }; target: { x: number; y: number; z: number } }) => {
    if (!controls || !camera) return;
    const { position, target } = event;
    camera.position.set(position.x, position.y, position.z);
    cameraTarget = target;
    controls.target.set(target.x, target.y, target.z);
    controls.update();
    saveBirdViewSettings();
  };
  panelBridge.on("settings:update", handleSettingsUpdate);
  panelBridge.on("settings:reset", handleSettingsReset);
  panelBridge.on("camera:focus", handleCameraFocus);
  panelBridge.on("camera:restore", handleCameraRestore);
  let updateTimeout: ReturnType<typeof setTimeout> | null = null;
  const debouncedUpdate = () => {
    if (updateTimeout) clearTimeout(updateTimeout);
    updateTimeout = setTimeout(() => {
      if (scene) updateNetworkData();
      updateTimeout = null;
    }, 16); // ~60fps max update rate
  };
  const unsubscribe1 = runtimeFrameEnv.subscribe(debouncedUpdate);
  const unsubscribe2 = runtimeFrameTimeIndex.subscribe(debouncedUpdate);
  const unsubscribe3 = runtimeFrameHistory.subscribe(debouncedUpdate);
  let stopRemoteGraphWatch = (): void => {};
  const restartRemoteGraphWatch = (runtimeMap: Map<string, Runtime>): void => {
    stopRemoteGraphWatch();
    stopRemoteGraphWatch = watchRuntimeGraphFrameCache(runtimeMap, {
      onApplied: () => {
        graphProjectionError = "";
      },
      onError: (error) => {
        graphProjectionError = error instanceof Error ? error.message : String(error || "Remote graph projection failed");
        console.error("REMOTE_GRAPH_PROJECTION_FAILED", error);
      },
    });
  };
  const unsubscribe4 = runtimes.subscribe((runtimeMap) => {
    debouncedUpdate();
    restartRemoteGraphWatch(runtimeMap);
  });
  const unsubscribe5 = runtimeView.subscribe(debouncedUpdate);
  const unsubscribe6 = runtimeGraphLiveFrameCache.subscribe(debouncedUpdate);
  const unsubscribe7 = networkMachineRuntime.subscribe(debouncedUpdate);
  const handleScenarioLoaded = () => {
    if (scene) updateNetworkData();
  };
  panelBridge.on("scenario:loaded", handleScenarioLoaded);
  if (scene) {
    updateNetworkData();
  }
  return () => {
    if (updateTimeout) clearTimeout(updateTimeout);
    unsubscribe1();
    unsubscribe2();
    unsubscribe3();
    unsubscribe4();
    unsubscribe5();
    unsubscribe6();
    unsubscribe7();
    stopRemoteGraphWatch();
    panelBridge.off("scenario:loaded", handleScenarioLoaded);
    panelBridge.off("vr:toggle", handleVRToggle);
    panelBridge.off("broadcast:toggle", handleBroadcastToggle);
    panelBridge.off("settings:update", handleSettingsUpdate);
    panelBridge.off("settings:reset", handleSettingsReset);
    panelBridge.off("camera:focus", handleCameraFocus);
    panelBridge.off("camera:restore", handleCameraRestore);
  };
});
let resizeObserver: ResizeObserver | null = null;
onDestroy(() => {
  immersiveWalletSurface?.dispose();
  immersiveWalletSurface = null;
  if (resizeObserver && container) {
    resizeObserver.disconnect();
    resizeObserver = null;
  }
  if (animationId) {
    cancelAnimationFrame(animationId);
    animationId = null;
  }
  if (renderer) {
    renderer.dispose();
  }
  if (scene) {
  }
  if (camera) {
  }
  if (controls) {
    if (typeof controls.dispose === "function") {
      controls.dispose();
    }
  }
  entityMeshMap.clear();
  clearMotionEffects();
});
function createGrid() {
  // Floor grid lines read as stray diagonal artifacts across empty space unless explicitly requested.
  if (!scene || presentMode || !showGrid) return;
  gridHelper = createGraphGrid(gridColor, gridOpacity, gridSize, gridDivisions);
  graphWorld.add(gridHelper);
}
function recreateGrid() {
  requestAnimationFrame(() => {
    if (!scene) return;
    if (gridHelper) {
      detachFromGraphWorld(gridHelper);
      gridHelper = null;
    }
    createGrid();
  });
}
async function initThreeJS() {
  if (renderer || scene) {
    return;
  }
  while (container.firstChild) {
    container.removeChild(container.firstChild);
  }
  try {
    const { OrbitControls: OC } = await import("three/examples/jsm/controls/OrbitControls.js");
    OrbitControlsConstructor = OC;
  } catch (error) {
    debug.warn("OrbitControls not available:", error);
  }
  if (!container) return;
  scene = new THREE.Scene();
  graphWorld = new THREE.Group();
  graphWorld.name = "xln-graph-world";
  scene.add(graphWorld);
  scene.background = new THREE.Color(PRESENTATION_BACKGROUND);
  createGrid();
  const containerWidth = container.clientWidth || window.innerWidth;
  const containerHeight = container.clientHeight || window.innerHeight;
  camera = new THREE.PerspectiveCamera(
    presentMode ? 42 : 52, // Long lens preserves linear dollar-bar proportions across the stage.
    containerWidth / containerHeight,
    0.01, // Near plane: zoom extremely close
    100000, // Far plane: see objects at extreme distances
  );
  applyPresentationCameraOffset(containerWidth, containerHeight);
  camera.position.set(0.41, 572.94, 38.32); // AHB top-down view
  const quality = graphRenderQualityFor(presentMode);
  const createdRenderer = await createGraphRenderer(rendererMode, { antialias: quality.antialias });
  if (!createdRenderer || !container) {
    console.warn("[Graph3D] Renderer unavailable - skipping 3D init");
    return;
  }
  renderer = createdRenderer;
  renderer.xr.enabled = !(typeof navigator !== "undefined" && navigator.webdriver); // Keep XR off in automation
  renderer.setSize(containerWidth, containerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, quality.maxPixelRatio));
  // Canvas pixels have no DOM nodes. Expose only detached rendered IDs, selection
  // and projected positions for observation; never Env, keys, commands or scene objects.
  Object.defineProperty(renderer.domElement, "xlnGraphSnapshot", { get: graphRenderSnapshot });
  container.appendChild(renderer.domElement);
  if (typeof window !== "undefined") {
    window.__debugScene = scene;
    window.__debugCamera = camera;
    window.__debugRenderer = renderer;
  }
  if (OrbitControlsConstructor) {
    controls = new OrbitControlsConstructor(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.05;
    controls.enableZoom = true;
    controls.enableRotate = true;
    controls.enablePan = true;
    controls.screenSpacePanning = true;
    controls.minDistance = 0; // No minimum - zoom into anything
    controls.maxDistance = Infinity; // No maximum - zoom out as far as you want
    controls.keys = { LEFT: "", UP: "", RIGHT: "", BOTTOM: "" };
    controls.target.set(-37, 511, -243);
    controls.update();
    controls.addEventListener("change", () => {
      panelBridge.emit("camera:update", {
        position: { x: camera.position.x, y: camera.position.y, z: camera.position.z },
        target: { x: controls.target.x, y: controls.target.y, z: controls.target.z },
        distance: camera.position.distanceTo(controls.target),
      });
    });
    // A hand on the camera always wins over a narrated camera move.
    controls.addEventListener("start", () => {
      cameraTween = null;
    });
    controls.target.set(cameraTarget.x, cameraTarget.y, cameraTarget.z);
    if (savedSettings.camera && !presentMode && !$networkMachineRuntime.selectedStep) {
      const cam = savedSettings.camera;
      camera.position.set(cam.position.x, cam.position.y, cam.position.z);
      controls.target.set(cam.target.x, cam.target.y, cam.target.z);
      camera.zoom = cam.zoom;
      camera.updateProjectionMatrix();
      controls.update();
    } else {
      controls.update();
    }
    controls.addEventListener("end", () => {
      saveBirdViewSettings();
    });
  }
  raycaster = new THREE.Raycaster();
  raycaster.params.Line = { threshold: 5 };
  mouse = new THREE.Vector2();
  const ambientLight = new THREE.AmbientLight(0x606060, 1.2); // Brighter for AR
  scene.add(ambientLight);
  const directionalLight = new THREE.DirectionalLight(0xffffff, 1.0);
  directionalLight.position.set(200, 50, 50); // Position light above grid center
  scene.add(directionalLight);
  const rimLight = new THREE.DirectionalLight(0x94a3b8, 0.45);
  rimLight.position.set(-200, 30, -50); // Opposite side
  scene.add(rimLight);
  renderer.domElement.addEventListener("mousedown", onMouseDown);
  renderer.domElement.addEventListener("mouseup", onMouseUp);
  renderer.domElement.addEventListener("mousemove", onMouseMove);
  renderer.domElement.addEventListener("mouseout", onMouseOut);
  renderer.domElement.addEventListener("click", onMouseClick);
  renderer.domElement.addEventListener("dblclick", onMouseDoubleClick);
  renderer.domElement.addEventListener("touchstart", onTouchStart, { passive: false });
  renderer.domElement.addEventListener("touchmove", onTouchMove, { passive: false });
  renderer.domElement.addEventListener("touchend", onTouchEnd);
  window.addEventListener("resize", onWindowResize);
  resizeObserver = new ResizeObserver(() => {
    if (resizeDebounceTimer) {
      clearTimeout(resizeDebounceTimer);
    }
    resizeDebounceTimer = window.setTimeout(() => {
      requestAnimationFrame(() => {
        onWindowResize();
      });
    }, 50); // 50ms debounce
  });
  resizeObserver.observe(container);
  if (isVRSupported && renderer) {
    setupVRControllers();
  }
}
function setupVRControllers() {
  if (!renderer || !scene) return;
  const geometry = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1.5)]);
  for (let index = 0; index < 2; index += 1) {
    const controller = renderer.xr.getController(index);
    controller.userData["sourceId"] = `xr:${index}`;
    controller.addEventListener("connected", (event) => {
      const inputSource = 'data' in event ? event.data as XRInputSource | undefined : undefined;
      const handedness = inputSource?.handedness || `slot-${index}`;
      const mode = inputSource?.targetRayMode || "unknown";
      controller.userData["sourceId"] = `xr:${mode}:${handedness}`;
      controller.userData["inputSource"] = inputSource ?? null;
      controller.visible = true;
    });
    controller.addEventListener("disconnected", () => {
      const sourceId = String(controller.userData["sourceId"] || `xr:${index}`);
      vrGrabs.delete(sourceId);
      controller.userData["inputSource"] = null;
      controller.visible = false;
    });
    controller.addEventListener("selectstart", onVRSelectStart);
    controller.addEventListener("selectend", onVRSelectEnd);
    const ray = new THREE.Line(geometry.clone(), new THREE.LineBasicMaterial({ color: 0x00ffff, opacity: 0.8, transparent: true }));
    ray.name = "xln-xr-target-ray";
    controller.add(ray);
    scene.add(controller);
  }
  geometry.dispose();
}
type VRGrab = { entity: GraphEntityData; controller: THREE.Object3D; sourceId: string; startPosition: THREE.Vector3; rayDistance: number };
const vrGrabs = new Map<string, VRGrab>();
function entityFromObject(object: THREE.Object3D | null | undefined): GraphEntityData | null {
  let current = object ?? null;
  while (current) {
    const entity = entities.find((candidate) => candidate.mesh === current);
    if (entity) return entity;
    if (current.parent === graphWorld || current.parent === scene) return null;
    current = current.parent;
  }
  return null;
}
function onVRSelectStart(event: { target: THREE.Object3D }) {
  const controller = event.target as THREE.Object3D;
  const sourceId = String(controller.userData["sourceId"] || controller.uuid);
  const tempMatrix = new THREE.Matrix4();
  tempMatrix.identity().extractRotation(controller.matrixWorld);
  const raycaster = new THREE.Raycaster();
  raycaster.ray.origin.setFromMatrixPosition(controller.matrixWorld);
  raycaster.ray.direction.set(0, 0, -1).applyMatrix4(tempMatrix);
  if (immersiveWalletSurface?.select(raycaster)) return;
  const intersects = raycaster.intersectObjects(
    entities.map((e) => e.mesh),
    true,
  );
  if (intersects.length > 0) {
    const hit = intersects[0];
    const entity = entityFromObject(hit?.object);
    if (entity) {
      graphGestureState = beginGraphGesture(graphGestureState, { sourceId, entityId: entity.id, at: performance.now() });
      vrGrabs.set(sourceId, { entity, controller, sourceId, startPosition: entity.position.clone(), rayDistance: hit?.distance ?? 1 });
      entity.isDragging = true;
    }
  }
}
function onVRSelectEnd(event: { target: THREE.Object3D }) {
  const controller = event.target as THREE.Object3D;
  const sourceId = String(controller.userData["sourceId"] || controller.uuid);
  const grab = vrGrabs.get(sourceId);
  if (grab) {
    const moved = grab.entity.position.distanceTo(grab.startPosition) > 0.5;
    const result = endGraphGesture(graphGestureState, {
      sourceId,
      entityId: grab.entity.id,
      at: performance.now(),
      moved,
    });
    graphGestureState = result.state;
    grab.entity.isDragging = false;
    handleGraphGestureOutcome(result.outcome, grab.entity);
    if (moved) {
      grab.entity.isPinned = true;
      saveEntityPositionOverride(grab.entity);
    }
    enforceSpacingConstraints();
    updateConnectionsForEntity(grab.entity.id);
    vrGrabs.delete(sourceId);
  }
}
async function enterVR() {
  if (!renderer || !isVRSupported) {
    debug.error("VR not supported on this device");
    return;
  }
  try {
    const sessionInit: XRSessionInit = {
      optionalFeatures: [
        "local-floor",
        "bounded-floor",
        "hand-tracking",
        "layers", // Vision Pro AR passthrough
        "dom-overlay", // Better UI integration
        "anchors", // Physical world anchoring
      ],
      requiredFeatures: [],
      domOverlay: { root: container },
    };
    if (!navigator.xr) throw new Error('GRAPH_XR_API_UNAVAILABLE');
    const session = await navigator.xr.requestSession("immersive-vr", sessionInit);
    await renderer.xr.setSession(session);
    isVRActive = true;
    immersiveWalletSurface?.dispose();
    const xrCamera = renderer.xr.getCamera();
    immersiveWalletSurface = new ImmersiveWalletSurface(scene, xrCamera, (identity, action) => {
      panelBridge.emit("openEntityOperations", { ...identity, action });
    });
    scene.background = null; // Transparent = passthrough mode
    graphWorld.scale.setScalar(0.01); // Graph units become table-sized meters; XR input stays unscaled.
    graphWorld.position.set(0, -0.5, -1);
    const createWelcomePanel = () => {
      const canvas = document.createElement("canvas");
      canvas.width = 1024;
      canvas.height = 512;
      const ctx = canvas.getContext("2d")!;
      const gradient = ctx.createLinearGradient(0, 0, 0, 512);
      gradient.addColorStop(0, "rgba(0, 0, 0, 0.95)");
      gradient.addColorStop(1, "rgba(10, 30, 50, 0.95)");
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, 1024, 512);
      ctx.strokeStyle = "#00ffff";
      ctx.lineWidth = 6;
      ctx.shadowColor = "#00ffff";
      ctx.shadowBlur = 20;
      ctx.strokeRect(3, 3, 1018, 506);
      ctx.shadowBlur = 0;
      ctx.fillStyle = "#00ffff";
      ctx.font = "bold 56px monospace";
      ctx.textAlign = "center";
      ctx.fillText("🏦 XLN FINANCIAL NETWORK", 512, 80);
      ctx.fillStyle = "#ffffff";
      ctx.font = "28px monospace";
      ctx.fillText("Cross-Jurisdictional Settlement System", 512, 130);
      ctx.font = "bold 32px monospace";
      ctx.fillStyle = "#4fd18b";
      ctx.fillText(" GREEN NUMBERS = Bank Reserves", 512, 200);
      ctx.fillStyle = "#00ff41";
      ctx.fillText("🔵 BLUE LINES = Open Accounts", 512, 250);
      ctx.fillStyle = "#ffff00";
      ctx.fillText("🟡 YELLOW DOTS = Payments Flowing", 512, 300);
      ctx.fillStyle = "#888888";
      ctx.font = "24px monospace";
      ctx.fillText("Payments auto-starting in 3 seconds...", 512, 380);
      ctx.fillStyle = "#aaaaaa";
      ctx.font = "italic 20px monospace";
      ctx.fillText("(Tap outside panel or wait 10s to dismiss)", 512, 420);
      const texture = new THREE.CanvasTexture(canvas);
      const material = new THREE.MeshBasicMaterial({
        map: texture,
        transparent: true,
        opacity: 1.0,
        side: THREE.DoubleSide,
      });
      const geometry = new THREE.PlaneGeometry(1.2, 0.6);
      const mesh = new THREE.Mesh(geometry, material);
      mesh.position.set(0, 0.2, -0.8); // In front of user at eye level
      scene.add(mesh);
      setTimeout(() => {
        scene.remove(mesh);
        mesh.geometry.dispose();
        mesh.material.map?.dispose();
        mesh.material.dispose();
      }, 10000);
      return mesh;
    };
    const welcomePanel = createWelcomePanel();
    setTimeout(() => {
      panelBridge.emit("auto-demo:start", {});
    }, 3000);
    renderer.setAnimationLoop(animate);
    session.addEventListener("end", () => {
      isVRActive = false;
      if (welcomePanel && scene) {
        scene.remove(welcomePanel);
        welcomePanel.geometry.dispose();
        welcomePanel.material.map?.dispose();
        welcomePanel.material.dispose();
      }
      scene.background = new THREE.Color(0x0a0a0a);
      graphWorld.scale.setScalar(1);
      graphWorld.position.set(0, 0, 0);
      immersiveWalletSurface?.dispose();
      immersiveWalletSurface = null;
      renderer.setAnimationLoop(null);
      animate();
    });
  } catch (error) {
    console.error("Failed to enter VR:", error);
    debug.error("VR session failed: " + (error as Error).message);
  }
}
async function exitVR() {
  if (renderer?.xr?.getSession) {
    const session = await renderer.xr.getSession();
    if (session) {
      await session.end();
    }
  }
}
function fitCameraToEntities(preferredEntityIds: ReadonlySet<string> = new Set()) {
  if (!camera || !controls || entities.length === 0) return;
  const shot = presentMode ? overviewShot() : focusShot(preferredEntityIds);
  if (!shot) return;
  camera.position.copy(shot.position);
  controls.target.copy(shot.target);
  controls.update();
}
/**
 * A replayed graph frame names its jurisdiction but carries no position for it. Float the
 * J-machine above the banks it settles, wherever the layout put them.
 */
function placeFloatingJMachines(): void {
  if (entities.length === 0) return;
  const nodeJurisdiction = new Map(mergedRuntimeGraph.nodes.map((n) => [n.entityId, n.selected.jurisdiction]));
  for (const projection of mergedRuntimeGraph.jMachines) {
    if (projection.selected.position) continue;
    const scoped = entities.filter((e) => nodeJurisdiction.get(e.id) === projection.selected.name);
    const pool = scoped.length > 0 ? scoped : entities;
    const box = new THREE.Box3().setFromPoints(pool.map((entity) => entity.position));
    const center = box.getCenter(new THREE.Vector3());
    const clearance = Math.max(...pool.map((entity) => entity.mesh.scale.x)) + labelScale * 3 + 22;
    jMachines.get(projection.selected.name)?.position.set(center.x, box.max.y + clearance, center.z);
  }
}
/**
 * Presentation sizes follow the network's span, so a two-bank stage reads as large as a
 * five-bank one. Labels are rebuilt only when the scale actually changes.
 */
function applyStageScale(): void {
  const unit = stageUnit(entities.map((entity) => entity.position));
  if (unit === stageScale && labelScale === stageLabelScale(unit)) return;
  stageScale = unit;
  labelScale = stageLabelScale(unit);
  lastLabelUpdateTimeIndex = Number.NaN;
  jMachines.forEach((group) => group.scale.setScalar(unit));
}
/** Bar scale: presentation uses strict currency table; interactive uses a 1M default scale for unlisted tokens. */
function updatePresentationCapacityScale(): void {
  const tokenIds = new Set<number>();
  for (const replica of getTimeAwareReplicas().values()) {
    for (const account of replica.state?.accounts?.values() ?? []) {
      for (const tokenId of account?.state?.deltas?.keys() ?? []) tokenIds.add(Number(tokenId));
    }
    const rawDebts = (replica.state as { debts?: Array<{ tokenId?: number }> } | undefined)?.debts;
    for (const debt of rawDebts ?? []) {
      if (debt?.tokenId) tokenIds.add(Number(debt.tokenId));
    }
  }
  if (tokenIds.size === 0 && selectedTokenId > 0) {
    tokenIds.add(selectedTokenId);
  }
  if (tokenIds.size === 0) {
    presentationCapacityScale = null;
    return;
  }
  const tokens = [...tokenIds].map((tokenId) => ({ tokenId, symbol: getTokenSymbol(tokenId), decimals: getTokenDecimals(tokenId) }));
  presentationCapacityScale = presentMode
    ? presentationCapacityScaleFor(tokens, stageScale)
    : interactiveCapacityScale(tokens, stageScale);
}
/** Presentation: what each account holds, in words, above its bars. */
function presentationAnnotation(): AccountAnnotationContext | null {
  if ((!presentMode && !$networkMachineRuntime.selectedStep) || !XLN?.deriveDelta) return null;
  const derive = XLN.deriveDelta;
  const networkCenter = entities.length > 0
    ? entities.reduce((sum, entity) => sum.add(entity.position), new THREE.Vector3()).multiplyScalar(1 / entities.length)
    : new THREE.Vector3();
  return {
    labelFor: (entityId) => String(mergedRuntimeGraph.nodes.find((node) => node.entityId === entityId)?.selected.label || getEntityShortName(entityId)),
    formatAmount: (tokenId, amount) => formatStageAmount(amount, getTokenDecimals(tokenId)),
    symbolOf: getTokenSymbol,
    derive: (delta, isLeft) => derive(delta, isLeft),
    lineHeight: (presentMode ? 0.52 : 0.8) * labelScale,
    networkCenter,
  };
}
/** Entity centres plus room for their labels, which are wider than the spheres. */
function framedPoints(entityIds: ReadonlySet<string>, includeJMachine: boolean): THREE.Vector3[] {
  const preferred = entities.filter((entity) => entityIds.has(entity.id));
  const labelReach = 2.2 * labelScale * 2.2;
  const points = (preferred.length >= 2 ? preferred : entities).flatMap((entity) => {
    const radius = entity.mesh.scale.x;
    return [
      entity.position.clone().add(new THREE.Vector3(-labelReach, 0, 0)),
      entity.position.clone().add(new THREE.Vector3(labelReach, radius + labelScale * 2.5, 0)),
      entity.position.clone().add(new THREE.Vector3(0, -radius, 0)),
      entity.position.clone().add(new THREE.Vector3(0, 0, radius)),
      entity.position.clone().add(new THREE.Vector3(0, 0, -radius)),
    ];
  });
  const jMachine = activeJMachine();
  if (includeJMachine && jMachine && presentMode) {
    // Box, the block that rises out of it, and the jurisdiction name to its right.
    const unit = stageScale;
    points.push(...[[0, 14], [-6, -6], [36, 0]].map(([x, y]) => jMachine.position.clone().add(new THREE.Vector3(x! * unit, y! * unit, 0))));
  } else if (includeJMachine && jMachine) {
    points.push(jMachine.position.clone().add(new THREE.Vector3(0, 10, 0)), jMachine.position.clone().add(new THREE.Vector3(0, -16, 0)));
  }
  return points;
}
function focusShot(entityIds: ReadonlySet<string>): CameraShot | null {
  const includeJ = Boolean($networkMachineRuntime.selectedStep);
  return frameGraphPoints(framedPoints(entityIds, includeJ), camera, { padding: includeJ ? 1.38 : 1.65, minDistance: 36 });
}
/** The whole network plus its J-machine: the presentation's establishing shot. */
function overviewShot(): CameraShot | null {
  const points = framedPoints(new Set(), true);
  const current = camera && controls ? camera.position.clone().sub(controls.target) : null;
  const direction = presentationViewDirection(entities.map((entity) => entity.position), current);
  return frameGraphPoints(points, camera, { padding: 1.32, minDistance: 56, direction });
}
function applyPresentationCameraOffset(widthPx: number, heightPx: number): void {
  if (!camera) return;
  if (!presentMode || widthPx <= 900 || heightPx <= 0) {
    camera.clearViewOffset();
    camera.updateProjectionMatrix();
    return;
  }
  const collapsed = Boolean(get(networkMachinePresentation)?.narrationCollapsed);
  const leftInset = collapsed ? 0 : Math.min(430, Math.max(382, Math.round(widthPx * 0.275) + 14));
  const bottomInset = 92;
  camera.setViewOffset(widthPx, heightPx, -Math.round(leftInset * 0.48), Math.round(bottomInset * 0.36), widthPx, heightPx);
  camera.updateProjectionMatrix();
}
function updateNetworkData() {
  if (!scene) return;
  const timeIndex = $runtimeFrameTimeIndex;
  updateAvailableTokens();
  const currentReplicas = graphReplicaProjection;
  const entityData: GraphEntityProfile[] = mergedRuntimeGraph.nodes.map((node) => ({
    entityId: node.entityId,
    metadata: {
      name: node.selected.label,
      isHub: node.selected.isHub,
      ...(node.selected.position ? { position: node.selected.position } : {}),
      provenance: node.provenance,
      desynchronized: node.desynchronized,
    },
  }));
  if (entityData.length === 0) {
    if (timeIndex >= 0) {
      debug.warn(`⚠️ No entity data found at frame ${timeIndex} - clearing network`);
    }
    clearNetwork(); // Proper clear - entities will be recreated on next frame with data
    return;
  }
  const connectionMap = new Map<string, Set<string>>();
  for (const [replicaKey, replica] of currentReplicas.entries()) {
    const entityId = String(replica.entityId || replicaKey.split(":")[0] || "")
      .trim()
      .toLowerCase();
    if (!entityId) throw new Error(`RuntimeGraphProjection replica has no entityId: ${replicaKey}`);
    const entityAccounts = replica.state?.accounts;
    if (!entityAccounts || entityAccounts.size === 0) continue;
    connectionMap.set(entityId, new Set(entityAccounts.keys()));
  }
  const connectionDegrees = new Map<string, number>();
  entityData.forEach((profile) => {
    const degree = connectionMap.get(profile.entityId)?.size || 0;
    connectionDegrees.set(profile.entityId, degree);
  });
  const sortedByDegree = [...connectionDegrees.entries()].sort((a, b) => b[1] - a[1]);
  const top3Hubs = new Set(sortedByDegree.slice(0, 3).map(([id]) => id));
  const currentEntityIds = new Set(entities.map((e) => e.id));
  const newEntityIds = new Set(entityData.map((e) => e.entityId));
  const toRemove = entities.filter((e) => !newEntityIds.has(e.id));
  const toAdd = entityData.filter((e) => !currentEntityIds.has(e.entityId));
  toRemove.forEach(detachEntityVisuals);
  entities = entities.filter((e) => newEntityIds.has(e.id));
  const removedIds = new Set(toRemove.map((e) => e.id));
  if (removedIds.size > 0) {
    connections.filter((c) => removedIds.has(c.from) || removedIds.has(c.to)).forEach(detachConnectionVisuals);
    connections = connections.filter((c) => !removedIds.has(c.from) && !removedIds.has(c.to));
  }
  const forceLayoutPositions = applyForceDirectedLayout(entityData, connectionMap);
  const entityMap = new Map(entities.map((e) => [e.id, e]));
  entityData.forEach((profile) => {
    const existing = entityMap.get(profile.entityId);
    if (existing) {
      existing.profile = profile;
      existing.isHub = top3Hubs.has(profile.entityId);
      existing.mesh.userData["isHub"] = existing.isHub;
    }
  });
  toAdd.forEach((profile, index) => {
    const isHub = top3Hubs.has(profile.entityId);
    createEntityNode(profile, index, entityData.length, forceLayoutPositions, isHub, currentReplicas);
  });
  if (presentMode) applyStageScale();
  else stageScale = stageUnit(entities.map((entity) => entity.position));
  placeFloatingJMachines();
  const graphSignature = [...mergedRuntimeGraph.sources.map((source) => source.runtimeId), ...mergedRuntimeGraph.nodes.map((node) => node.entityId), ...mergedRuntimeGraph.accounts.map((account) => account.accountId)].join("|");
  if (graphSignature && graphSignature !== autoFittedGraphSignature) {
    if (presentMode) {
      if (!autoFittedGraphSignature) fitCameraToEntities();
      directedCueId = null;
    } else if (!savedSettings.camera || Boolean($networkMachineRuntime.selectedStep)) {
      fitCameraToEntities(connectedRuntimeGraphEntityIds(mergedRuntimeGraph));
    }
    autoFittedGraphSignature = graphSignature;
  }
  if (connections.length > 0 || debtVisuals.length > 0) {
    connections.forEach(detachConnectionVisuals);
    connections = [];
    clearDebtVisuals();
  }
  if (selectedGraphEntityId && !entities.some((entity) => entity.id === selectedGraphEntityId)) {
    selectedGraphEntityId = "";
  }
  const nextStepIdx = $networkMachineRuntime.selectedStepIndex;
  const stepDiff = Math.abs(nextStepIdx - prevSelectedStepIdx);
  if (stepTweenCommitted && prevSelectedStepIdx >= 0 && stepDiff === 1 && graphReplicaProjection.size > 0) {
    stepTweenFrom = stepTweenInterp ?? stepTweenCommitted;
    stepTweenStartMs = performance.now();
    stepTweenInterp = interpolateGraphReplicas(stepTweenFrom, graphReplicaProjection, 0);
  } else {
    stepTweenFrom = null;
    stepTweenStartMs = 0;
    stepTweenInterp = null;
  }
  stepTweenCommitted = graphReplicaProjection;
  prevSelectedStepIdx = nextStepIdx;
  updateGraphSelectionVisual();
  updatePresentationCapacityScale();
  createConnections();
  applyNetworkMachineRuntimeHighlight();
  const motion = currentStepMotion();
  playStepMotion(motion);
  directStep(motion);
}
function removeRuntimeHighlight(parent: THREE.Object3D): void {
  const existing = parent.getObjectByName("network-machine-runtime-highlight");
  if (!existing) return;
  parent.remove(existing);
  if (existing instanceof THREE.Mesh || existing instanceof THREE.Line) {
    if (existing instanceof THREE.Mesh) existing.geometry.dispose();
    const materials = Array.isArray(existing.material) ? existing.material : [existing.material];
    materials.forEach((material) => material.dispose());
  }
}
function applyNetworkMachineRuntimeHighlight(): void {
  const step = $networkMachineRuntime.selectedStep;
  // Runtime halos tell runtimes apart only when merging multiple runtime sources;
  // on a single-network replay a shell on every sphere is pure clutter.
  const activeRuntimeId = presentMode || mergedRuntimeGraph.sources.length <= 1 ? "" : step?.activeRuntimeId || "";
  const activeColor = step?.activeRuntimeColor || "#ffffff";
  for (const entity of entities) {
    removeRuntimeHighlight(entity.mesh);
    const provenance = mergedRuntimeGraph.nodes.find((node) => node.entityId === entity.id)?.provenance ?? [];
    if (!activeRuntimeId || !provenance.includes(activeRuntimeId)) continue;
    const shell = new THREE.Mesh(
      new THREE.RingGeometry(1.12, 1.18, 48),
      new THREE.MeshBasicMaterial({ color: activeColor, transparent: true, opacity: 0.72, side: THREE.DoubleSide, depthWrite: false }),
    );
    shell.name = "network-machine-runtime-highlight";
    shell.userData["runtimeId"] = activeRuntimeId;
    entity.mesh.add(shell);
  }
  for (const connection of connections) {
    removeRuntimeHighlight(connection.line);
    const accountId = [connection.from, connection.to].sort().join(":");
    const provenance = mergedRuntimeGraph.accounts.find((account) => account.accountId === accountId)?.provenance ?? [];
    if (!activeRuntimeId || !provenance.includes(activeRuntimeId)) continue;
    const glow = new THREE.Line(connection.line.geometry, new THREE.LineBasicMaterial({ color: activeColor, transparent: true, opacity: 0.65, depthTest: false }));
    glow.name = "network-machine-runtime-highlight";
    glow.userData["runtimeId"] = activeRuntimeId;
    connection.line.add(glow);
  }
}
function clearNetwork() {
  entities.forEach(detachEntityVisuals);
  entities = [];
  connections.forEach(detachConnectionVisuals);
  connections = [];
  clearDebtVisuals();
  clearMotionEffects();
}
function applyForceDirectedLayout(profiles: GraphEntityProfile[], connectionMap: Map<string, Set<string>>) {
  if (!forceLayoutEnabled) {
    return applySimpleRadialLayout(profiles, connectionMap);
  }
  const overrides = presentMode || Boolean($networkMachineRuntime.selectedStep) ? new Map() : graphPositionOverrides;
  forceLayoutCache = resolveRuntimeGraphLayout(mergedRuntimeGraph, overrides, forceLayoutCache);
  return new Map(Array.from(forceLayoutCache.positions, ([entityId, node]) => [entityId, new THREE.Vector3(node.position.x, node.position.y, node.position.z)]));
}
function applySimpleRadialLayout(profiles: GraphEntityProfile[], connectionMap: Map<string, Set<string>>) {
  return buildSimpleRadialLayout(profiles, connectionMap, compareStableText);
}
function createEntityNode(profile: GraphEntityProfile, index: number, total: number, forceLayoutPositions: Map<string, THREE.Vector3>, isHub: boolean, passedReplicas?: Map<string, GraphReplicaLike>) {
  const currentReplicas = passedReplicas || getTimeAwareReplicas();
  const replica = findReplicaForEntity(profile.entityId, currentReplicas);
  const replayingScenario = presentMode || Boolean($networkMachineRuntime.selectedStep);
  const node = createGraphEntityNode({
    profile,
    index,
    total,
    forceLayoutPosition: forceLayoutPositions.get(profile.entityId),
    forceLayoutEnabled,
    isHub,
    replica,
    userPosition: replayingScenario ? undefined : graphPositionOverrides.get(profile.entityId),
    persistedPosition: replayingScenario ? undefined : $entityPositions.get(profile.entityId),
    defaultJurisdiction: env && 'activeJurisdiction' in env ? env.activeJurisdiction || "default" : "default",
    resolveJMachinePosition: (jurisdictionName) => {
      const stored = env?.state.jReplicas?.get(jurisdictionName)?.position;
      if (stored) return stored;
      const mesh = jMachines.get(jurisdictionName);
      return mesh ? { x: mesh.position.x, y: mesh.position.y, z: mesh.position.z } : null;
    },
    selectedTokenId,
    getEntitySize: getEntitySizeForToken,
    labelContent: entityLabelContent(profile.entityId),
    labelScale,
    isVrActive: isVRActive,
  });
  graphWorld.add(node.mesh);
  entities.push(node);
}
function createConnections() {
  clearDebtVisuals();
  const processedConnections = new Set<string>();
  const currentReplicas = getTimeAwareReplicas();
  if (currentReplicas.size > 0) {
    for (const [replicaKey, replica] of currentReplicas.entries()) {
      const [entityId] = replicaKey.split(":");
      const entityAccounts = replica.state?.accounts;
      if (!entityAccounts || !entityId) continue;
      for (const accountKey of entityAccounts.keys()) {
        const counterpartyId = String(accountKey);
        if (!counterpartyId) continue;
        const connectionKey = [entityId, counterpartyId].sort().join("<->");
        if (processedConnections.has(connectionKey)) continue;
        processedConnections.add(connectionKey);
        const fromEntity = entities.find((e) => e.id === entityId);
        const toEntity = entities.find((e) => e.id === counterpartyId);
        if (fromEntity && toEntity) {
          createConnectionLine(fromEntity, toEntity, entityId, counterpartyId, replica);
        } else {
          debug.warn(`🔗 Missing entity for connection: ${entityId} ↔ ${counterpartyId}`);
        }
      }
    }
    const radiusScale = presentMode ? stageBarRadiusScale(stageScale) : Math.max(1.85, stageBarRadiusScale(stageScale) * 0.72);
    debtVisuals = buildGraphDebtVisuals({
      graphWorld,
      entities,
      replicas: currentReplicas,
      barRadiusScale: radiusScale,
      capacityScale: presentationCapacityScale,
      portfolioScale: settings.portfolioScale || 5000,
      getTokenDecimals,
      annotation: presentationAnnotation(),
    });
  }
}
// ---------------------------------------------------------------------------------------
// Step motion: replay and live feed the same source; capacity bars glide |Δ| directly,
// while Depository block finality rises quietly from the J-Machine.
// ---------------------------------------------------------------------------------------
/** Replay: the selected step's motion. Live: the change since the last projected network. */
function currentStepMotion(): NetworkStepMotion | null {
  const state = $networkMachineRuntime;
  if (state.selectedStep) {
    liveMotionBaseline = null;
    return state.motion;
  }
  return liveStepMotion(graphProjections);
}
function liveStepMotion(projections: RuntimeGraphProjection[]): NetworkStepMotion | null {
  const signature = projections.map((projection) => `${projection.source.runtimeId}:${projection.source.height}`).sort().join("|");
  const baseline = liveMotionBaseline;
  if (baseline?.signature === signature) return null;
  liveMotionBaseline = { signature, projections };
  if (!baseline) return null;
  return deriveNetworkStepMotion({ key: `live:${signature}`, previous: baseline.projections, current: projections, activity: [] });
}
function motionDurationMs(): number {
  return Math.min(1200, Math.max(300, 800 / $networkMachineDemo.speed));
}
function resolveMotionEndpoint(endpoint: MotionEndpoint): MotionAnchor | null {
  if (endpoint.kind === "jmachine") {
    const jMachine = activeJMachine();
    return jMachine ? { position: jMachine.position, radius: presentMode ? 4 * stageScale : 6 } : null;
  }
  const entity = entities.find((candidate) => candidate.id === endpoint.entityId);
  return entity ? { position: entity.position, radius: entity.mesh.scale.x } : null;
}
function resetFrameActivity(motion: NetworkStepMotion): void {
  currentFrameActivity = { activeEntities: new Set(), incomingFlows: new Map(), outgoingFlows: new Map() };
  for (const flow of motion.flows) {
    if (flow.kind === "ack") continue;
    currentFrameActivity.activeEntities.add(flow.fromEntityId);
    currentFrameActivity.activeEntities.add(flow.toEntityId);
    currentFrameActivity.outgoingFlows.set(flow.fromEntityId, [...(currentFrameActivity.outgoingFlows.get(flow.fromEntityId) ?? []), flow.toEntityId]);
    currentFrameActivity.incomingFlows.set(flow.toEntityId, [...(currentFrameActivity.incomingFlows.get(flow.toEntityId) ?? []), flow.fromEntityId]);
    triggerEntityActivity(flow.fromEntityId);
    triggerEntityActivity(flow.toEntityId);
  }
}
function playStepMotion(motion: NetworkStepMotion | null): void {
  if (!motion || motion.key === lastPlayedMotionKey || !graphWorld) return;
  lastPlayedMotionKey = motion.key;
  resetFrameActivity(motion);
  if (motion.jFinalized > 0 && broadcastEnabled && activeJMachine()) {
    const startMs = performance.now();
    const durationMs = motionDurationMs();
    const group = createMotionBlock(motion.jFinalized > 1 ? `${motion.jFinalized} blocks final` : "Block final");
    group.scale.setScalar(stageScale);
    graphWorld.add(group);
    motionEffects.push({ type: "block", group, startMs, durationMs: durationMs * 1.6, rise: 16 * stageScale });
    gridPulseIntensity = 0.6;
  }
}
function animateMotionEffects(nowMs: number): void {
  let removed = false;
  for (let index = motionEffects.length - 1; index >= 0; index -= 1) {
    const effect = motionEffects[index]!;
    if (advanceMotionEffect(effect, nowMs, resolveMotionEndpoint)) continue;
    motionEffectObjects(effect).forEach(detachFromGraphWorld);
    motionEffects.splice(index, 1);
    removed = true;
  }
  if (removed) motionEffects = motionEffects;
}
function clearMotionEffects(): void {
  motionEffects.forEach((effect) => motionEffectObjects(effect).forEach(detachFromGraphWorld));
  motionEffects = [];
}
// ---------------------------------------------------------------------------------------
// Step direction: the active cue's camera and focus.
// ---------------------------------------------------------------------------------------
const CAMERA_TWEEN_MS = 1400;
function startCameraTween(to: CameraShot | null): void {
  if (!to || !camera || !controls) return;
  cameraTween = { from: currentCameraShot(camera, controls.target), to, startMs: performance.now(), durationMs: CAMERA_TWEEN_MS };
}
/**
 * A cue with a camera flies there. In presentation, a cue without one returns to the
 * establishing shot: the audience keeps the whole network and its J-machine in view, and
 * the focus is carried by dimming. Only a cue change (or a growing network) moves the
 * camera, so stepping inside one narration never yanks the view.
 */
function directStep(motion: NetworkStepMotion | null): void {
  const step = $networkMachineRuntime.selectedStep;
  const cue = step ? activeNetworkMachineCue(step.cues) : null;
  graphFocus = resolveNetworkCueFocus(cue, step ? motion : null);
  const cueId = cue?.id ?? "";
  if (cueId === directedCueId) return;
  directedCueId = cueId;
  if (cue?.camera) {
    startCameraTween(shotFromCameraCue(cue.camera, camera.fov));
    return;
  }
  if (presentMode) startCameraTween(overviewShot());
}
function applyGraphFocus(): void {
  const focus = graphFocus;
  if (!focus) {
    litEntityIds = null;
    if (!appliedFocusKey) return;
    appliedFocusKey = "";
    entities.forEach((entity) => setGraphObjectDimmed(entity.mesh, false));
    connections.forEach((connection) => {
      setGraphObjectDimmed(connection.progressBars, false);
      connection.mempoolBoxes.forEach((box) => setGraphObjectDimmed(box, false));
    });
    debtVisuals.forEach((group) => setGraphObjectDimmed(group, false));
    clearRouteHighlight();
    if (availableRoutes.length > 0) highlightRoutePath(availableRoutes[selectedRouteIndex]);
    return;
  }
  appliedFocusKey = focus.key;
  const litAccounts = new Set(focus.accountIds);
  const litEntities = new Set(focus.entityIds);
  if (focus.includeEntityAccounts) {
    for (const connection of connections) {
      if (!focus.entityIds.has(connection.from) && !focus.entityIds.has(connection.to)) continue;
      litAccounts.add(canonicalAccountId(connection.from, connection.to));
      litEntities.add(connection.from).add(connection.to);
    }
  }
  litEntityIds = litEntities;
  for (const entity of entities) setGraphObjectDimmed(entity.mesh, !litEntities.has(entity.id));
  for (const connection of connections) {
    const lit = litAccounts.has(canonicalAccountId(connection.from, connection.to));
    const line = connection.line.material as THREE.LineDashedMaterial;
    line.opacity = lit ? 0.95 : 0.05;
    line.color.setHex(lit ? 0x7dd3fc : 0x444444);
    setGraphObjectDimmed(connection.progressBars, !lit);
    connection.mempoolBoxes.forEach((box) => setGraphObjectDimmed(box, !lit));
  }
  for (const group of debtVisuals) setGraphObjectDimmed(group, false);
}
function updateConnectionsForEntity(entityId: string) {
  connections.forEach((conn) => {
    if (conn.from === entityId || conn.to === entityId) {
      const fromEntity = entities.find((e) => e.id === conn.from);
      const toEntity = entities.find((e) => e.id === conn.to);
      if (fromEntity && toEntity) {
        const posAttr = conn.line.geometry.getAttribute("position");
        if (posAttr && posAttr.array) {
          const positions = posAttr.array as Float32Array;
          positions[0] = fromEntity.position.x;
          positions[1] = fromEntity.position.y;
          positions[2] = fromEntity.position.z;
          positions[3] = toEntity.position.x;
          positions[4] = toEntity.position.y;
          positions[5] = toEntity.position.z;
          posAttr.needsUpdate = true;
          conn.line.computeLineDistances();
        }
        if (conn.progressBars) {
          detachFromGraphWorld(conn.progressBars);
          for (const box of conn.mempoolBoxes) detachFromGraphWorld(box);
          const replica = findReplicaForEntity(conn.from) ?? findReplicaForEntity(conn.to);
          if (replica) {
            const { bars, mempoolBoxes } = createAccountBarsForConnection(fromEntity, toEntity, conn.from, conn.to, replica);
            conn.progressBars = bars;
            conn.mempoolBoxes = mempoolBoxes;
          }
        }
      }
    }
  });
}
function createConnectionLine(fromEntity: GraphEntityData, toEntity: GraphEntityData, fromId: string, toId: string, _replica: GraphReplicaLike) {
  const currentReplicas = getTimeAwareReplicas();
  connections.push(
    buildGraphConnection({
      graphWorld,
      fromEntity,
      toEntity,
      fromId,
      toId,
      replicas: currentReplicas,
      runtime: XLN,
      theme: settings.theme,
      barsMode,
      portfolioScale: settings.portfolioScale || 5000,
      barRadiusScale: presentMode ? stageBarRadiusScale(stageScale) : Math.max(1.85, stageBarRadiusScale(stageScale) * 0.72),
      capacityScale: presentationCapacityScale,
      annotation: presentationAnnotation(),
      getEntitySize: getEntitySizeForToken,
    }),
  );
}
function createAccountBarsForConnection(fromEntity: GraphEntityData, toEntity: GraphEntityData, fromId: string, toId: string, _replica: GraphReplicaLike) {
  return buildGraphAccountVisuals({
    graphWorld,
    fromEntity,
    toEntity,
    fromId,
    toId,
    replicas: getTimeAwareReplicas(),
    runtime: XLN,
    theme: settings.theme,
    barsMode,
    portfolioScale: settings.portfolioScale || 5000,
    barRadiusScale: presentMode ? stageBarRadiusScale(stageScale) : Math.max(1.85, stageBarRadiusScale(stageScale) * 0.72),
    capacityScale: presentationCapacityScale,
    annotation: presentationAnnotation(),
    getEntitySize: getEntitySizeForToken,
  });
}
/** Presentation: entities the current narration is about; null when nothing is dimmed. */
let litEntityIds: ReadonlySet<string> | null = null;
function entityLabelContent(entityId: string): EntityLabelContent {
  const projectedLabel = String(mergedRuntimeGraph.nodes.find((node) => node.entityId === entityId)?.selected.label || "").trim();
  const entityName = projectedLabel && projectedLabel.toLowerCase() !== entityId.toLowerCase() ? projectedLabel : getEntityShortName(entityId);
  const currentReplicas = getTimeAwareReplicas();
  const replica = findReplicaForEntity(entityId, currentReplicas);
  const flag = getGraphEntityFlag(replica?.signerId);
  const reserve = replica?.state?.reserves ? graphReserveValue(replica.state.reserves, String(selectedTokenId)) : 0n;
  if (presentMode) return presentationLabelContent(entityId, entityName, reserve);
  const balanceStr = replica?.state?.reserves ? formatGraphReserveBadge(reserve, getTokenDecimals(selectedTokenId), getTokenSymbol(selectedTokenId)) : "";
  return {
    flag,
    labelText: entityName + balanceStr,
    key: `${entityName}|${flag}|${balanceStr}|${labelScale}|${isVRActive ? "vr" : "screen"}`,
  };
}
/**
 * Presentation label: "Alice" over "reserve 2.0M" and, on the step that moved it, the change
 * since the R-frame before ("+200K"). A bank with no reserve shows its name only.
 */
let previousReserves: { frames: unknown; tokenId: number; reserves: Map<string, bigint> } | null = null;
/** Reserves one R-frame before the selected step, read once per step (labels redraw every frame). */
function previousReserveOf(entityId: string): bigint | undefined {
  const frames = $networkMachineRuntime.previousFrames;
  if (frames.size === 0) return undefined;
  if (previousReserves?.frames !== frames || previousReserves.tokenId !== selectedTokenId) {
    previousReserves = { frames, tokenId: selectedTokenId, reserves: reservesByEntity(frames, selectedTokenId) };
  }
  return previousReserves.reserves.get(entityId);
}
function presentationLabelContent(entityId: string, entityName: string, reserve: bigint): EntityLabelContent {
  const decimals = getTokenDecimals(selectedTokenId);
  const previous = previousReserveOf(entityId);
  const change = previous === undefined ? 0n : reserve - previous;
  const dimmed = litEntityIds !== null && !litEntityIds.has(entityId);
  const detail = reserve > 0n || change !== 0n
    ? { text: `reserve ${formatStageAmount(reserve, decimals)}`, ...(change !== 0n ? { change: { text: formatStageChange(change, decimals), positive: change > 0n } } : {}) }
    : undefined;
  return {
    flag: "",
    labelText: entityName,
    ...(detail ? { detail } : {}),
    ...(dimmed ? { dimmed } : {}),
    key: `${entityName}|${detail?.text ?? ""}|${detail?.change?.text ?? ""}|${dimmed}|${labelScale}`,
  };
}
function updateMempoolIndicators() {
  if (presentMode) {
    entities.forEach((entity) => {
      if (entity.mempoolIndicator) entity.mempoolIndicator.visible = false;
    });
    return;
  }
  const currentReplicas = getTimeAwareReplicas();
  entities.forEach((entity) => {
    const replica = findReplicaForEntity(entity.id, currentReplicas);
    const entityMempoolCount = replica?.mempool?.length || 0;
    let accountMempoolOut = 0;
    let accountMempoolIn = 0;
    if (replica?.state?.accounts) {
      for (const [, account] of replica.state.accounts) {
        const pending = graphAccountMempoolCount(account);
        accountMempoolOut += pending;
      }
    }
    for (const [otherKey, otherReplica] of currentReplicas.entries()) {
      const [otherEntityId] = otherKey.split(":");
      if (otherEntityId === entity.id) continue;
      if (otherReplica?.state?.accounts) {
        const accountToUs = otherReplica.state.accounts.get(entity.id);
        const incoming = graphAccountMempoolCount(accountToUs);
        if (incoming > 0) {
          accountMempoolIn += incoming;
        }
      }
    }
    const totalOut = entityMempoolCount + accountMempoolOut;
    const totalIn = accountMempoolIn;
    if (totalOut === 0 && totalIn === 0) {
      if (entity.mempoolIndicator) {
        entity.mempoolIndicator.visible = false;
      }
      return;
    }
    if (!entity.mempoolIndicator) {
      entity.mempoolIndicator = createMempoolIndicator(entity.id);
      entity.mesh.add(entity.mempoolIndicator);
    }
    positionMempoolIndicator(entity.mempoolIndicator, entity.mesh.scale.x);
    entity.mempoolIndicator.visible = true;
    const canvas = entity.mempoolIndicator.userData["canvas"] as HTMLCanvasElement;
    const context = entity.mempoolIndicator.userData["context"] as CanvasRenderingContext2D;
    context.clearRect(0, 0, canvas.width, canvas.height);
    if (totalOut > 0) {
      context.font = "bold 24px sans-serif";
      context.textAlign = "center";
      context.fillStyle = "#ff8800"; // Orange for outgoing
      context.fillText(`↑${totalOut}`, 32, 36);
    }
    if (totalIn > 0) {
      context.font = "bold 24px sans-serif";
      context.textAlign = "center";
      context.fillStyle = "#00ccff"; // Cyan for incoming
      context.fillText(`↓${totalIn}`, 96, 36);
    }
    const texture = entity.mempoolIndicator.material.map as THREE.CanvasTexture;
    texture.needsUpdate = true;
  });
}
function updateEntityLabels() {
  if (!camera) return;
  const currentReplicas = getTimeAwareReplicas();
  // Either timeline moving (local Time Machine or NetworkMachine step) refreshes labels.
  const currentTimeIndex = get(runtimeFrameTimeIndex) * 100_000 + $networkMachineRuntime.selectedStepIndex;
  const forceRecreateLabels = currentTimeIndex !== lastLabelUpdateTimeIndex;
  if (forceRecreateLabels) {
    lastLabelUpdateTimeIndex = currentTimeIndex;
  }
  // Presentation: banks below the network's middle hang their names under the sphere, where
  // no account line rises through them.
  const middleY = entities.reduce((sum, entity) => sum + entity.position.y, 0) / Math.max(1, entities.length);
  entities.forEach((entity) => {
    const content = entityLabelContent(entity.id);
    const contentChanged = entity.label?.userData["contentKey"] !== content.key;
    if (!entity.label || forceRecreateLabels || contentChanged) {
      if (entity.label) {
        entity.mesh.remove(entity.label);
        if (entity.label.material?.map) {
          entity.label.material.map.dispose();
        }
        entity.label.material?.dispose();
      }
      entity.label = createEntityLabel(content, labelScale, isVRActive);
      entity.mesh.add(entity.label);
    }
    if (entity.label.parent !== entity.mesh) {
      graphWorld.remove(entity.label);
      entity.mesh.add(entity.label);
    }
    positionEntityLabel(entity.label, entity.mesh.scale.x, presentMode && entity.position.y < middleY - 1);
    const replica = findReplicaForEntity(entity.id, currentReplicas);
    const reserveAmount = graphReserveValue(replica?.state?.reserves, String(selectedTokenId));
    const hasDebts = Array.isArray((replica?.state as { debts?: Array<{ remaining?: bigint }> } | undefined)?.debts)
      && ((replica?.state as { debts?: Array<{ remaining?: bigint }> }).debts ?? []).some((d) => BigInt(d?.remaining ?? 0n) > 0n);
    if (forceRecreateLabels) {
      // Restore focus dimming first: the colours below are the base the next dim starts from.
      setGraphObjectDimmed(entity.mesh, false);
      const material = entity.mesh.material as THREE.MeshLambertMaterial;
      if (material && !entity.mesh.userData["isFed"]) {
        material.transparent = false;
        material.opacity = 1.0;
        material.depthWrite = true;
        if (reserveAmount > 0n) {
          material.color.setHex(0x22c55e);
          material.emissive.setHex(0x064e3b);
          material.emissiveIntensity = entity.isHub ? 0.32 : 0.2;
        } else if (hasDebts) {
          material.color.setHex(0x7f1d1d);
          material.emissive.setHex(0x450a0a);
          material.emissiveIntensity = 0.35;
        } else {
          material.color.setHex(0x475569);
          material.emissive.setHex(0x1e293b);
          material.emissiveIntensity = 0.16;
        }
      }
    }
  });
}
let animateCallCount = 0;
let renderFps = 0;
let frameTime = 0;
const perfMonitor = new PerformanceMonitor((metrics: PerfMetrics) => {
  renderFps = Math.min(metrics.fps, 9999);
  frameTime = metrics.frameTime;
});
function animate() {
  perfMonitor.begin(); // Start FPS measurement
  if (!renderer?.xr?.isPresenting) {
    animationId = requestAnimationFrame(animate);
  }
  animateCallCount++;
  for (const grab of vrGrabs.values()) {
    const controllerWorldPosition = new THREE.Vector3().setFromMatrixPosition(grab.controller.matrixWorld);
    const controllerWorldRotation = new THREE.Matrix4().extractRotation(grab.controller.matrixWorld);
    const rayDirection = new THREE.Vector3(0, 0, -1).applyMatrix4(controllerWorldRotation).normalize();
    const rayPoint = controllerWorldPosition.add(rayDirection.multiplyScalar(grab.rayDistance));
    const graphPosition = graphWorld.worldToLocal(rayPoint);
    grab.entity.mesh.position.copy(graphPosition);
    grab.entity.position.copy(graphPosition);
    updateConnectionsForEntity(grab.entity.id);
  }
  if ((rotationX > 0 || rotationY > 0 || rotationZ > 0) && controls) {
    const maxRotationSpeed = 0.01; // Maximum rotation speed at slider = 10000
    const currentPosition = camera.position.clone();
    const target = controls.target.clone();
    const offset = currentPosition.sub(target);
    let newOffset = offset.clone();
    if (rotationX > 0) {
      const angleX = (rotationX / 10000) * maxRotationSpeed;
      const newY = newOffset.y * Math.cos(angleX) - newOffset.z * Math.sin(angleX);
      const newZ = newOffset.y * Math.sin(angleX) + newOffset.z * Math.cos(angleX);
      newOffset.y = newY;
      newOffset.z = newZ;
    }
    if (rotationY > 0) {
      const angleY = (rotationY / 10000) * maxRotationSpeed;
      const newX = newOffset.x * Math.cos(angleY) - newOffset.z * Math.sin(angleY);
      const newZ = newOffset.x * Math.sin(angleY) + newOffset.z * Math.cos(angleY);
      newOffset.x = newX;
      newOffset.z = newZ;
    }
    if (rotationZ > 0) {
      const angleZ = (rotationZ / 10000) * maxRotationSpeed;
      const newX = newOffset.x * Math.cos(angleZ) - newOffset.y * Math.sin(angleZ);
      const newY = newOffset.x * Math.sin(angleZ) + newOffset.y * Math.cos(angleZ);
      newOffset.x = newX;
      newOffset.y = newY;
    }
    camera.position.x = target.x + newOffset.x;
    camera.position.y = target.y + newOffset.y;
    camera.position.z = target.z + newOffset.z;
    camera.lookAt(target);
    if (Math.random() < 0.01) {
      saveBirdViewSettings();
    }
  }
  if (autoRotate && controls && camera) {
    const radiansPerSecond = (autoRotateSpeed / 60) * (2 * Math.PI); // RPM to rad/s
    const radiansPerFrame = radiansPerSecond / 60; // Assuming 60 FPS
    const currentPos = camera.position.clone();
    const target = controls.target.clone();
    const offset = currentPos.sub(target);
    const cos = Math.cos(radiansPerFrame);
    const sin = Math.sin(radiansPerFrame);
    const newX = offset.x * cos - offset.z * sin;
    const newZ = offset.x * sin + offset.z * cos;
    camera.position.x = target.x + newX;
    camera.position.z = target.z + newZ;
    camera.lookAt(target);
  }
  if (cameraTween && camera && controls && advanceCameraTween(cameraTween, performance.now(), camera, controls.target)) {
    cameraTween = null;
  }
  if (controls) {
    controls.update();
  } else {
    if (scene) {
      scene.rotation.y += 0.002;
    }
  }
  applyCollisionRepulsion();
  animateEntityPulses();
  updateEntityLabels();
  updateMempoolIndicators();
  applyGraphFocus();
  if (presentMode && camera) jMachines.forEach((group) => keepJMachineLabelBeside(group, camera));
  if (stepTweenStartMs > 0 && stepTweenFrom) {
    const dur = Math.min(620, Math.max(220, 520 / $networkMachineDemo.speed));
    const rawT = (performance.now() - stepTweenStartMs) / dur;
    if (rawT >= 1) {
      stepTweenStartMs = 0;
      stepTweenFrom = null;
      stepTweenInterp = null;
    } else {
      stepTweenInterp = interpolateGraphReplicas(stepTweenFrom, graphReplicaProjection, rawT);
    }
    connections.forEach(detachConnectionVisuals);
    connections = [];
    createConnections();
    appliedFocusKey = "";
    applyGraphFocus();
    lastLabelUpdateTimeIndex = Number.NaN;
  }
  if (camera && controls && container && presentationCapacityScale) {
    const ch = container.clientHeight || window.innerHeight || 900;
    const unitPerMinor = presentationCapacityScale.get(selectedTokenId) ?? presentationCapacityScale.values().next().value ?? 0;
    const nextRuler = computeStageScaleRuler(camera, controls.target, ch, unitPerMinor, getTokenDecimals(selectedTokenId), getTokenSymbol(selectedTokenId));
    if (nextRuler?.label !== stageScaleRuler?.label || nextRuler?.widthPx !== stageScaleRuler?.widthPx) {
      stageScaleRuler = nextRuler;
    }
  }
  animateMotionEffects(performance.now());
  if (gridPulseIntensity > 0 && gridHelper) {
    gridPulseIntensity *= 0.95; // Exponential decay
    if (gridPulseIntensity < 0.01) gridPulseIntensity = 0;
    const baseMaterial = gridHelper.material as THREE.LineBasicMaterial;
    const pulseColor = new THREE.Color(gridColor).lerp(
      new THREE.Color(0x00ff88), // Bright green
      gridPulseIntensity,
    );
    baseMaterial.color = pulseColor;
    baseMaterial.opacity = gridOpacity + gridPulseIntensity * 0.3; // Brighten on pulse
  }
  if (renderer && camera) {
    renderer.render(scene, camera);
    perfMonitor.end(); // Complete FPS measurement
  }
}
let lastConnectionRebuild = 0;
let needsConnectionRebuild = false;
function applyCollisionRepulsion() {
  if (isDragging || presentMode || Boolean($networkMachineRuntime.selectedStep)) return;
  let anyMoved = false;
  for (let i = 0; i < entities.length; i++) {
    for (let j = i + 1; j < entities.length; j++) {
      const entityA = entities[i];
      const entityB = entities[j];
      if (!entityA || !entityB) continue;
      const radiusA = getEntitySizeForToken(entityA.id, selectedTokenId);
      const radiusB = getEntitySizeForToken(entityB.id, selectedTokenId);
      const distance = entityA.position.distanceTo(entityB.position);
      const minDistance = radiusA + radiusB;
      if (distance < minDistance && distance > 0.01) {
        const overlap = minDistance - distance;
        const direction = new THREE.Vector3().subVectors(entityB.position, entityA.position).normalize();
        const pushStrength = overlap * 0.5; // Gentle continuous push
        if (!entityA.isPinned && !entityB.isPinned) {
          entityA.position.add(direction.clone().multiplyScalar(-pushStrength / 2));
          entityB.position.add(direction.clone().multiplyScalar(pushStrength / 2));
          entityA.mesh.position.copy(entityA.position);
          entityB.mesh.position.copy(entityB.position);
          anyMoved = true;
        } else if (entityA.isPinned && !entityB.isPinned) {
          entityB.position.add(direction.clone().multiplyScalar(pushStrength));
          entityB.mesh.position.copy(entityB.position);
          anyMoved = true;
        } else if (!entityA.isPinned && entityB.isPinned) {
          entityA.position.add(direction.clone().multiplyScalar(-pushStrength));
          entityA.mesh.position.copy(entityA.position);
          anyMoved = true;
        }
      }
    }
  }
  if (anyMoved) {
    needsConnectionRebuild = true;
  }
  const now = Date.now();
  if (needsConnectionRebuild && now - lastConnectionRebuild > 100) {
    connections.forEach(detachConnectionVisuals);
    connections = [];
    createConnections();
    needsConnectionRebuild = false;
    lastConnectionRebuild = now;
  }
}
function animateEntityPulses() {
  const currentReplicas = getTimeAwareReplicas();
  entities.forEach((entity) => {
    if (!entity.mesh) return;
    const entityId = entity.id;
    const material = entity.mesh.material as THREE.MeshLambertMaterial;
    if (!material?.emissive) {
      throw new Error("FINTECH-SAFETY: Entity material missing emissive property");
    }
    let baseSize = getEntitySizeForToken(entityId, selectedTokenId);
    if (entity.mesh.userData["isFed"]) {
      baseSize = baseSize * 3;
    }
    const currentScale = entity.mesh.scale.x;
    const newScale = currentScale + (baseSize - currentScale) * 0.14;
    entity.mesh.scale.setScalar(newScale);
    if (!entity.mesh.userData["isFed"] && hoveredObject !== entity.mesh) {
      const replica = findReplicaForEntity(entityId, currentReplicas);
      const hasReserves = checkEntityHasReserves(entityId);
      const hasDebts = Array.isArray((replica?.state as { debts?: Array<{ remaining?: bigint }> } | undefined)?.debts)
        && ((replica?.state as { debts?: Array<{ remaining?: bigint }> }).debts ?? []).some((d) => BigInt(d?.remaining ?? 0n) > 0n);
      const dimmed = litEntityIds !== null && !litEntityIds.has(entityId);
      if (!dimmed) {
        if (hasReserves) {
          material.color.setHex(0x22c55e);
          material.emissive.setHex(0x064e3b);
          material.emissiveIntensity = entity.isHub ? 0.32 : 0.2;
        } else if (hasDebts) {
          material.color.setHex(0x7f1d1d);
          material.emissive.setHex(0x450a0a);
          material.emissiveIntensity = 0.35;
        } else {
          material.color.setHex(0x475569);
          material.emissive.setHex(0x1e293b);
          material.emissiveIntensity = 0.16;
        }
      }
    }
    if (entity.activityRing) {
      entity.mesh.remove(entity.activityRing);
      entity.activityRing.geometry.dispose();
      (entity.activityRing.material as THREE.Material).dispose();
      entity.activityRing = null;
    }
  });
}
function triggerEntityActivity(entityId: string) {
  const entity = entities.find((e) => e.id === entityId);
  if (entity) {
    entity.lastActivity = Date.now();
  }
}
function enforceSpacingConstraints() {
  let anyAdjusted = true;
  let iterations = 0;
  const maxIterations = 10; // Prevent infinite loop
  while (anyAdjusted && iterations < maxIterations) {
    anyAdjusted = false;
    iterations++;
    for (let i = 0; i < entities.length; i++) {
      for (let j = i + 1; j < entities.length; j++) {
        const entityA = entities[i];
        const entityB = entities[j];
        if (!entityA || !entityB) continue;
        const connection = connections.find((c) => (c.from === entityA.id && c.to === entityB.id) || (c.from === entityB.id && c.to === entityA.id));
        if (!connection) continue;
        const entityASizeData = getEntitySizeForToken(entityA.id, selectedTokenId);
        const entityBSizeData = getEntitySizeForToken(entityB.id, selectedTokenId);
        const currentReplicas = getTimeAwareReplicas();
        let totalBarsLength = 0;
        const fromReplica = findReplicaForEntity(entityA.id, currentReplicas);
        if (fromReplica?.state?.accounts) {
          const accountData = fromReplica.state.accounts.get(entityB.id);
          if (accountData) {
            const tokenDelta = getAccountTokenDelta(accountData, selectedTokenId);
            if (tokenDelta) {
              const derived = XLN?.deriveDelta(tokenDelta, entityA.id < entityB.id);
              if (!derived) continue;
              const globalScale = settings.portfolioScale || 5000;
              const decimals = getTokenDecimals(selectedTokenId);
              const tokensToVisualUnits = 0.00001;
              const barScale = (tokensToVisualUnits / Math.pow(10, decimals)) * (globalScale / 5000);
              totalBarsLength = (Number(derived.peerCreditLimit) + Number(derived.collateral) + Number(derived.ownCreditLimit)) * barScale;
            }
          }
        }
        const minGapSpread = 2; // Spread mode: small gap in middle
        const minGapClose = 1; // Close mode: small gap on each side
        const requiredGap = barsMode === "spread" ? minGapSpread : 2 * minGapClose;
        const minDistance = entityASizeData + entityBSizeData + totalBarsLength + requiredGap;
        const currentDistance = entityA.position.distanceTo(entityB.position);
        if (currentDistance < minDistance) {
          const pushDistance = minDistance - currentDistance;
          const direction = new THREE.Vector3().subVectors(entityB.position, entityA.position).normalize();
          anyAdjusted = true;
          if (!entityA.isPinned && !entityB.isPinned) {
            entityA.position.add(direction.clone().multiplyScalar(-pushDistance / 2));
            entityB.position.add(direction.clone().multiplyScalar(pushDistance / 2));
            entityA.mesh.position.copy(entityA.position);
            entityB.mesh.position.copy(entityB.position);
          } else if (entityA.isPinned && !entityB.isPinned) {
            entityB.position.add(direction.clone().multiplyScalar(pushDistance));
            entityB.mesh.position.copy(entityB.position);
          } else if (!entityA.isPinned && entityB.isPinned) {
            entityA.position.add(direction.clone().multiplyScalar(-pushDistance));
            entityA.mesh.position.copy(entityA.position);
          } else {
            debug.warn(`⚠️ Both entities pinned but too close: ${entityA.id.slice(-4)} ↔ ${entityB.id.slice(-4)}`);
          }
        }
      }
    }
  } // End while loop
  if (iterations > 1) {
  }
  connections.forEach(detachConnectionVisuals);
  connections = [];
  createConnections();
}
function onMouseDown(event: MouseEvent) {
  if (event.button !== 0) return;
  const rect = renderer.domElement.getBoundingClientRect();
  mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(mouse, camera);
  const entityMeshes = entities.map((e) => e.mesh);
  const intersects = raycaster.intersectObjects(entityMeshes);
  if (intersects.length > 0) {
    const intersectedObject = intersects[0]?.object;
    if (!intersectedObject) return;
    const entity = entityFromObject(intersectedObject);
    if (!entity) return;
    event.preventDefault();
    if (controls) {
      controls.enabled = false;
    }
    isDragging = true;
    hasMoved = false; // Reset movement flag for this drag
    draggedEntity = entity;
    selectGraphEntity(entity);
    entity.isDragging = true;
    dragPlane.setFromNormalAndCoplanarPoint(camera.getWorldDirection(new THREE.Vector3()).normalize(), entity.position);
    const intersection = new THREE.Vector3();
    raycaster.ray.intersectPlane(dragPlane, intersection);
    dragOffset.subVectors(entity.position, intersection);
    if (entity.mesh.material instanceof THREE.MeshLambertMaterial) {
      entity.mesh.material.emissive.setHex(0x00ff88);
    }
  }
}
function onMouseUp(_event: MouseEvent) {
  if (draggedEntity && isDragging) {
    if (hasMoved) {
      draggedEntity.isPinned = true;
    }
    draggedEntity.isDragging = false;
    if (draggedEntity.mesh.material instanceof THREE.MeshLambertMaterial) {
      draggedEntity.mesh.material.emissive.setHex(0x002200);
    }
    if (hasMoved) {
      enforceSpacingConstraints();
      saveEntityPositionOverride(draggedEntity);
      justDragged = true;
      setTimeout(() => {
        justDragged = false;
      }, 100); // Clear flag after 100ms
    }
    draggedEntity = null;
    isDragging = false;
  }
  if (controls) {
    controls.enabled = true;
  }
}
function connectionFromObject(target: THREE.Object3D): GraphConnectionData | null {
  let cursor: THREE.Object3D | null = target;
  while (cursor) {
    const match = connections.find((c) => c.line === cursor || c.progressBars === cursor);
    if (match) return match;
    cursor = cursor.parent;
  }
  return null;
}
function connectionPickTargets(): THREE.Object3D[] {
  const targets: THREE.Object3D[] = [];
  for (const c of connections) {
    targets.push(c.line);
    if (c.progressBars) targets.push(c.progressBars);
  }
  return targets;
}
function onMouseMove(event: MouseEvent) {
  const rect = renderer.domElement.getBoundingClientRect();
  mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(mouse, camera);
  if (isDragging && draggedEntity) {
    hasMoved = true; // Actual movement occurred
    const intersection = new THREE.Vector3();
    raycaster.ray.intersectPlane(dragPlane, intersection);
    draggedEntity.position.copy(intersection.add(dragOffset));
    draggedEntity.mesh.position.copy(draggedEntity.position);
    updateConnectionsForEntity(draggedEntity.id);
    return; // Skip hover logic while dragging
  }
  const entityMeshes = entities.map((e) => e.mesh);
  const entityIntersects = raycaster.intersectObjects(entityMeshes);
  const lineIntersects = raycaster.intersectObjects(connectionPickTargets(), true);
  if (entityIntersects.length > 0) {
    const intersectedObject = entityIntersects[0]?.object;
    if (!intersectedObject) {
      throw new Error("FINTECH-SAFETY: No intersected object found");
    }
    const entity = entityFromObject(intersectedObject);
    if (!entity) {
      tooltip.visible = false;
      dualTooltip.visible = false;
      return;
    }
    if (hoveredObject !== entity.mesh) {
      hoveredObject = entity.mesh;
      const balanceInfo = getEntityBalanceInfo(entity.id);
      tooltip = {
        visible: true,
        x: event.clientX,
        y: event.clientY,
        content: balanceInfo || "No reserves",
      };
      const mesh = entity.mesh;
      const material = mesh.material as THREE.MeshLambertMaterial;
      if (!material?.emissive) {
        throw new Error("FINTECH-SAFETY: Entity material missing emissive property");
      }
      material.emissive.setHex(0x444400);
    } else if (tooltip.visible) {
      tooltip = { ...tooltip, x: event.clientX, y: event.clientY };
    }
  } else if (lineIntersects.length > 0) {
    const intersectedObj = lineIntersects[0]?.object;
    if (!intersectedObj) return;
    const connection = connectionFromObject(intersectedObj);
    if (!connection) return;
    if (hoveredObject !== connection.line) {
      if (hoveredObject) {
        try { resetHoveredObjectHighlight(hoveredObject); } catch { /* ignore */ }
      }
      hoveredObject = connection.line;
      const dualInfo = getDualConnectionAccountInfo(connection.from, connection.to);
      dualTooltip = {
        visible: true,
        x: event.clientX,
        y: event.clientY,
        leftContent: dualInfo.left,
        rightContent: dualInfo.right,
        leftEntity: dualInfo.leftEntity,
        rightEntity: dualInfo.rightEntity,
      };
      tooltip.visible = false;
      const lineMaterial = connection.line.material as THREE.LineDashedMaterial;
      if (lineMaterial?.color) lineMaterial.color.setHex(0x38e0b8);
    } else if (dualTooltip.visible) {
      dualTooltip = { ...dualTooltip, x: event.clientX, y: event.clientY };
    }
  } else {
    if (hoveredObject) {
      try {
        resetHoveredObjectHighlight(hoveredObject);
      } catch (e) {
        debug.warn("Failed to reset highlight:", e);
      }
      hoveredObject = null;
      tooltip.visible = false;
      dualTooltip.visible = false;
    }
  }
}
function onMouseOut() {
  if (hoveredObject) {
    try {
      resetHoveredObjectHighlight(hoveredObject);
    } catch (e) {
      debug.warn("Failed to reset highlight on mouse out:", e);
    }
    hoveredObject = null;
  }
  tooltip.visible = false;
  dualTooltip.visible = false;
}
function onMouseClick(event: MouseEvent) {
  if (justDragged) {
    return;
  }
  const rect = renderer.domElement.getBoundingClientRect();
  mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(mouse, camera);
  const jMachineObjects: THREE.Object3D[] = [];
  jMachines.forEach((group) => {
    group.children.forEach((child) => jMachineObjects.push(child));
  });
  const jMachineIntersects = raycaster.intersectObjects(jMachineObjects);
  if (jMachineIntersects.length > 0 && jMachineIntersects[0]) {
    const clickedMesh = jMachineIntersects[0].object;
    const clickedJMachine = [...jMachines.values()].find((group) => group.children.includes(clickedMesh)) ?? null;
    if (clickedJMachine && clickedJMachine.userData['type'] === "jMachine") {
      const pos = clickedJMachine.userData['position'] as { x: number; y: number; z: number };
      const name = String(clickedJMachine.userData['jurisdictionName']);
      if (controls && pos) {
        cameraTarget = pos;
        controls.target.set(pos.x, pos.y, pos.z);
        controls.update();
      }
      panelBridge.emit("openJurisdiction", { jurisdictionName: name });
      return; // Don't process entity clicks
    }
  }
  const entityMeshes = entities.map((e) => e.mesh);
  const intersects = raycaster.intersectObjects(entityMeshes);
  if (intersects.length > 0) {
    const intersectedObject = intersects[0]?.object;
    if (!intersectedObject) {
      throw new Error("FINTECH-SAFETY: No intersected object in click");
    }
    const entity = entityFromObject(intersectedObject);
    if (!entity || !entity.id) {
      return;
    }
    selectedConnectionPair = null;
    showAllRcpanInspector = false;
    selectGraphEntity(entity);
    return;
  }
  const connectionHits = raycaster.intersectObjects(connectionPickTargets(), true);
  if (connectionHits.length > 0 && connectionHits[0]?.object) {
    const conn = connectionFromObject(connectionHits[0].object);
    if (conn) {
      selectedGraphEntityId = "";
      updateGraphSelectionVisual();
      selectedConnectionPair = [conn.from, conn.to];
      showAllRcpanInspector = false;
      return;
    }
  }
  selectedGraphEntityId = "";
  selectedConnectionPair = null;
  updateGraphSelectionVisual();
}
function updateGraphSelectionVisual(): void {
  for (const entity of entities) {
    const previous = entity.mesh.getObjectByName("graph-selection-highlight");
    if (previous) {
      entity.mesh.remove(previous);
      if (previous instanceof THREE.Mesh) {
        previous.geometry.dispose();
        const materials = Array.isArray(previous.material) ? previous.material : [previous.material];
        materials.forEach((material) => material.dispose());
      }
    }
    if (entity.id !== selectedGraphEntityId) continue;
    const ring = new THREE.Mesh(new THREE.TorusGeometry(1.35, 0.07, 8, 36), new THREE.MeshBasicMaterial({ color: 0x00ff88, transparent: true, opacity: 0.95, depthTest: false }));
    ring.name = "graph-selection-highlight";
    ring.rotation.x = Math.PI / 2;
    entity.mesh.add(ring);
  }
}
function selectGraphEntity(entity: GraphEntityData): void {
  if (!entity.id) throw new Error("GRAPH_ENTITY_ID_REQUIRED");
  selectedGraphEntityId = entity.id;
  updateGraphSelectionVisual();
  triggerEntityActivity(entity.id);
  panelBridge.emit("entity:selected", { entityId: entity.id });
}
async function openGraphEntityWallet(entity: GraphEntityData): Promise<void> {
  selectGraphEntity(entity);
  saveBirdViewSettings(false);
  const mergedNode = mergedRuntimeGraph.nodes.find((node) => node.entityId === entity.id);
  const targetRuntimeId = requireActionableGraphNodeRuntimeId(mergedNode, $activeRuntimeId);
  if (targetRuntimeId !== $activeRuntimeId) {
    if (!$runtimes.has(targetRuntimeId)) throw new Error(`GRAPH_ENTITY_RUNTIME_MISSING:${targetRuntimeId}`);
    await runtimeOperations.selectRuntime(targetRuntimeId);
  }
  const actionableState = mergedNode?.states.find((state) => state.runtimeId === targetRuntimeId);
  const entityName = mergedNode?.selected.label || getEntityName(entity.id);
  const signerId = actionableState?.signerId || getSignerIdForEntity(entity.id);
  if (isVRActive && immersiveWalletSurface) {
    immersiveWalletSurface.open({ entityId: entity.id, entityName: entityName || entity.id, signerId: signerId || entity.id });
  }
  panelBridge.emit("openEntityOperations", {
    entityId: entity.id,
    entityName: entityName || entity.id,
    signerId: signerId || entity.id,
  });
}
function requestGraphEntityWallet(entity: GraphEntityData): void {
  void openGraphEntityWallet(entity).catch((error) => {
    graphProjectionError = error instanceof Error ? error.message : String(error);
    console.error("Failed to open graph entity wallet:", error);
  });
}
function handleGraphGestureOutcome(outcome: GraphGestureOutcome, entity: GraphEntityData): void {
  if (outcome === "open") requestGraphEntityWallet(entity);
  else if (outcome === "select" || outcome === "drag-end") selectGraphEntity(entity);
}
function graphRenderSnapshot() {
  const rect = renderer?.domElement?.getBoundingClientRect?.();
  return {
    scope: $runtimeGraphScope,
    canonicity: $runtimeGraphCanonicity,
    sources: mergedRuntimeGraph.sources.map((source) => source.runtimeId),
    nodes: entities.map((entity) => {
      const world = entity.mesh.getWorldPosition(new THREE.Vector3());
      const projected = world.clone().project(camera);
      return {
        entityId: entity.id,
        label: mergedRuntimeGraph.nodes.find((node) => node.entityId === entity.id)?.selected.label ?? entity.id,
        provenance: [...(mergedRuntimeGraph.nodes.find((node) => node.entityId === entity.id)?.provenance ?? [])],
        selected: entity.id === selectedGraphEntityId,
        screen: rect
          ? {
              x: rect.left + ((projected.x + 1) / 2) * rect.width,
              y: rect.top + ((1 - projected.y) / 2) * rect.height,
            }
          : null,
      };
    }),
    accounts: mergedRuntimeGraph.accounts.map((account) => ({ accountId: account.accountId, provenance: [...account.provenance] })),
    timeline: $networkMachineRuntime.selectedStep
      ? {
          runtimeId: $networkMachineRuntime.selectedStep.activeRuntimeId,
          height: $networkMachineRuntime.selectedStep.event.height,
          timestamp: $networkMachineRuntime.selectedStep.event.timestamp,
        }
      : null,
  };
}
registerDebugSurface("graph", () => ({ snapshot: graphRenderSnapshot }));
function getEntityName(entityId: string): string {
  return getGraphEntityNameFromGossip(env?.gossip, entityId);
}
function getSignerIdForEntity(entityId: string): string {
  return getGraphSignerIdForEntity(getTimeAwareReplicas(), entityId);
}
function onMouseDoubleClick(event: MouseEvent) {
  const rect = renderer.domElement.getBoundingClientRect();
  mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(mouse, camera);
  const entityMeshes = entities.map((e) => e.mesh);
  const intersects = raycaster.intersectObjects(entityMeshes);
  if (intersects.length > 0) {
    const intersectedObject = intersects[0]?.object;
    if (!intersectedObject) {
      throw new Error("FINTECH-SAFETY: No intersected object in double-click");
    }
    const entity = entityFromObject(intersectedObject);
    if (!entity) {
      console.warn("Double-click: Could not find entity for object", intersectedObject);
      return; // Gracefully ignore instead of throwing
    }
    requestGraphEntityWallet(entity);
  }
}
function onTouchStart(event: TouchEvent) {
  event.preventDefault();
  if (event.touches.length === 1) {
    const touch = event.touches[0];
    const rect = renderer.domElement.getBoundingClientRect();
    mouse.x = ((touch!.clientX - rect.left) / rect.width) * 2 - 1;
    mouse.y = -((touch!.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(mouse, camera);
    const entityMeshes = entities.map((e) => e.mesh);
    const intersects = raycaster.intersectObjects(entityMeshes);
    if (intersects.length > 0) {
      const intersectedObject = intersects[0]?.object;
      if (!intersectedObject) return;
      const entity = entityFromObject(intersectedObject);
      if (!entity) return;
      if (controls) {
        controls.enabled = false;
      }
      isDragging = true;
      hasMoved = false; // Reset movement flag for this drag
      draggedEntity = entity;
      graphGestureState = beginGraphGesture(graphGestureState, { sourceId: "touch:primary", entityId: entity.id, at: event.timeStamp });
      entity.isDragging = true;
      dragPlane.setFromNormalAndCoplanarPoint(camera.getWorldDirection(new THREE.Vector3()).normalize(), entity.position);
      const intersection = new THREE.Vector3();
      raycaster.ray.intersectPlane(dragPlane, intersection);
      dragOffset.subVectors(entity.position, intersection);
      if (entity.mesh.material instanceof THREE.MeshLambertMaterial) {
        entity.mesh.material.emissive.setHex(0x00ff88);
      }
    }
  }
}
function onTouchMove(event: TouchEvent) {
  event.preventDefault();
  if (event.touches.length === 1) {
    const touch = event.touches[0];
    const rect = renderer.domElement.getBoundingClientRect();
    mouse.x = ((touch!.clientX - rect.left) / rect.width) * 2 - 1;
    mouse.y = -((touch!.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(mouse, camera);
    if (isDragging && draggedEntity) {
      hasMoved = true; // Actual movement occurred
      const intersection = new THREE.Vector3();
      raycaster.ray.intersectPlane(dragPlane, intersection);
      draggedEntity.position.copy(intersection.add(dragOffset));
      draggedEntity.mesh.position.copy(draggedEntity.position);
    }
  }
}
function onTouchEnd(event: TouchEvent) {
  event.preventDefault();
  if (draggedEntity && isDragging) {
    const releasedEntity = draggedEntity;
    const result = endGraphGesture(graphGestureState, {
      sourceId: "touch:primary",
      entityId: releasedEntity.id,
      at: event.timeStamp,
      moved: hasMoved,
    });
    graphGestureState = result.state;
    if (hasMoved) {
      draggedEntity.isPinned = true;
    }
    draggedEntity.isDragging = false;
    if (draggedEntity.mesh.material instanceof THREE.MeshLambertMaterial) {
      draggedEntity.mesh.material.emissive.setHex(0x002200);
    }
    if (hasMoved) {
      enforceSpacingConstraints();
      saveEntityPositionOverride(draggedEntity);
      justDragged = true;
      setTimeout(() => {
        justDragged = false;
      }, 100);
    }
    draggedEntity = null;
    isDragging = false;
    handleGraphGestureOutcome(result.outcome, releasedEntity);
  }
  if (controls) {
    controls.enabled = true;
  }
}
function highlightRoutePath(route: (typeof availableRoutes)[0] | undefined) {
  if (!route) {
    clearRouteHighlight();
    return;
  }
  clearRouteHighlight();
  for (let i = 0; i < route.path.length - 1; i++) {
    const from = route.path[i];
    const to = route.path[i + 1];
    if (!from || !to) continue;
    const connection = connections.find((c) => (c.from === from && c.to === to) || (c.from === to && c.to === from));
    if (connection) {
      const lineMaterial = connection.line.material as THREE.LineDashedMaterial;
      lineMaterial.opacity = 0.8; // Bright highlight
      lineMaterial.color.setHex(0x00ff88); // Green for selected route
    }
  }
}
function clearRouteHighlight() {
  const themeColors = getGraphThemeColors(settings.theme);
  const connectionColor = parseInt(themeColors.connectionColor.replace("#", "0x"));
  connections.forEach((connection) => {
    const lineMaterial = connection.line.material as THREE.LineDashedMaterial;
    lineMaterial.opacity = 0.3; // Default opacity
    lineMaterial.color.setHex(connectionColor); // Theme color
  });
}
function updateAvailableTokens() {
  availableTokens = collectGraphTokenIds(getTimeAwareReplicas());
  if (!availableTokens.includes(selectedTokenId) && $runtimeFrameTimeIndex === -1) {
    selectedTokenId = availableTokens.includes(1) ? 1 : availableTokens[0]!;
    saveBirdViewSettings();
  }
}
let lastLabelUpdateTimeIndex = -999; // Track for label updates on frame change
const PRESENTATION_MIN_ENTITY_SIZE = 2.2;
function getEntitySizeForToken(entityId: string, tokenId: number): number {
  const size = getGraphEntitySizeForToken({
    replicas: getTimeAwareReplicas(),
    entityId,
    tokenId,
    tokenDecimals: getTokenDecimals(tokenId),
    sizeMultiplier: entitySizeMultiplier,
  });
  // Reserves still scale the sphere; credit-only banks stay readable in both interactive and presentation stages.
  const minSize = presentMode ? PRESENTATION_MIN_ENTITY_SIZE * stageScale : 1.5 * stageScale;
  return Math.max(minSize, size);
}
function checkEntityHasReserves(entityId: string): boolean {
  return graphEntityHasReserves(getTimeAwareReplicas(), entityId);
}
function calculateAvailableRoutes(from: string, to: string) {
  if (!env) {
    availableRoutes = [];
    return;
  }
  availableRoutes = buildGraphAvailableRoutes({
    replicas: getTimeAwareReplicas(),
    from,
    to,
    getEntityShortName,
  });
  selectedRouteIndex = 0;
}
function getEntityBalanceInfo(entityId: string): string {
  return formatGraphEntityBalanceInfo({
    entityId,
    replicas: getTimeAwareReplicas(),
    selectedTokenId,
    getTokenSymbol,
    getTokenDecimals,
  });
}
function getEntityShortName(entityId: string): string {
  return formatGraphEntityShortNameFromReplicas({
    entityId,
    replicas: getTimeAwareReplicas(),
    getEntityShortId: (value) => XLN?.getEntityShortId?.(value),
  });
}
function getDualConnectionAccountInfo(entityA: string, entityB: string): { left: string; right: string; leftEntity: string; rightEntity: string } {
  return formatGraphDualConnectionAccountInfoFromReplicas({
    entityA,
    entityB,
    replicas: getTimeAwareReplicas(),
    selectedTokenId,
    getAccountTokenDelta,
    deriveEntry: (tokenDelta, isLeft) => deriveGraphEntry(XLN, tokenDelta, isLeft),
    getEntityShortName,
    getTokenDecimals,
  });
}
function onWindowResize() {
  if (!camera || !renderer || !container) return;
  const containerWidth = container.clientWidth || window.innerWidth;
  const containerHeight = container.clientHeight || window.innerHeight;
  camera.aspect = containerWidth / containerHeight;
  applyPresentationCameraOffset(containerWidth, containerHeight);
  renderer.setSize(containerWidth, containerHeight);
}
function toggleBarsMode() {
  barsMode = barsMode === "close" ? "spread" : "close";
  saveBirdViewSettings();
  if (scene) {
    connections.forEach(detachConnectionVisuals);
    connections = [];
    createConnections();
  }
}
function inspectorEntityLabel(entityId: string): string {
  const projected = String(mergedRuntimeGraph.nodes.find((n) => n.entityId === entityId)?.selected.label || "").trim();
  return projected && projected.toLowerCase() !== entityId.toLowerCase() ? projected : getEntityShortName(entityId);
}
const inspectorTokenOf = (tokenId: number) => ({ symbol: getTokenSymbol(tokenId), decimals: getTokenDecimals(tokenId) });
$: narrationCollapsed = Boolean($networkMachinePresentation?.narrationCollapsed);
$: if (camera && container && presentMode) {
  void narrationCollapsed;
  applyPresentationCameraOffset(container.clientWidth || window.innerWidth, container.clientHeight || window.innerHeight);
}
$: deriveDeltaFn = XLN?.deriveDelta ?? null;
$: allowInspector = !presentMode || narrationCollapsed;
$: allRcpanAccounts = (allowInspector && deriveDeltaFn)
  ? rcpanAccountsFromReplicas(graphReplicaProjection, (delta, isLeft) => deriveDeltaFn(delta, isLeft), inspectorEntityLabel)
  : [] as RcpanAccountView[];
$: inspectorRcpanAccounts = (allowInspector && deriveDeltaFn && (selectedConnectionPair || selectedGraphEntityId || showAllRcpanInspector))
  ? rcpanAccountsFromReplicas(
      graphReplicaProjection,
      (delta, isLeft) => deriveDeltaFn(delta, isLeft),
      inspectorEntityLabel,
      showAllRcpanInspector
        ? undefined
        : { pair: selectedConnectionPair, entityId: selectedGraphEntityId || null },
    )
  : [] as RcpanAccountView[];
$: inspectorOpen = allowInspector && Boolean(selectedConnectionPair || selectedGraphEntityId || showAllRcpanInspector);
$: inspectorTitle = showAllRcpanInspector
  ? `All RCPAN Accounts (${allRcpanAccounts.length})`
  : selectedConnectionPair
    ? `${inspectorEntityLabel(selectedConnectionPair[0])} ↔ ${inspectorEntityLabel(selectedConnectionPair[1])}`
    : selectedGraphEntityId
      ? inspectorEntityLabel(selectedGraphEntityId)
      : "";
$: inspectorReserves = selectedGraphEntityId ? getEntityBalanceInfo(selectedGraphEntityId) : "";
$: canOpenSelectedWallet = Boolean(selectedGraphEntityId && entities.some((e) => e.id === selectedGraphEntityId) && $runtimes.size > 0);
function handleOpenSelectedWallet(): void {
  const entity = entities.find((e) => e.id === selectedGraphEntityId);
  if (entity) requestGraphEntityWallet(entity);
}
function handleCloseInspector(): void {
  selectedGraphEntityId = "";
  selectedConnectionPair = null;
  showAllRcpanInspector = false;
  updateGraphSelectionVisual();
}
function handleToggleAllRcpan(): void {
  showAllRcpanInspector = !showAllRcpanInspector;
  if (showAllRcpanInspector) {
    selectedConnectionPair = null;
  }
}
function handleFitCamera(): void {
  fitCameraToEntities(connectedRuntimeGraphEntityIds(mergedRuntimeGraph));
}
async function handleLoadDemoTrail(slug: string): Promise<void> {
  activeDemoTrail = slug;
  if (!slug) {
    networkMachineRuntimeOperations.dispose();
    return;
  }
  autoFittedGraphSignature = "";
  const trail = await fetchDemoNetworkTrail(slug);
  const machine = await networkMachineRuntimeOperations.loadTrail(trail);
  const condenseIdx = machine.steps.findIndex((step) => step.cues.some((cue) => cue.condensePrior === true));
  await networkMachineRuntimeOperations.selectStep(condenseIdx >= 0 ? condenseIdx : 0);
}
function handleOpenPresentMode(): void {
  const slug = activeDemoTrail || new URLSearchParams(window.location.search).get("trail")?.trim() || DEMO_STORY[0]?.trail || "ahb";
  window.location.assign(demoChapterHref(slug));
}
function handleVrPaymentClick(): void {
  if (entities.length < 2) return;
  const from = entities[Math.floor(Math.random() * entities.length)];
  const to = entities[Math.floor(Math.random() * entities.length)];
  if (from && to && from.id !== to.id) {
    panelBridge.emit("vr:payment", { from: from.id, to: to.id });
  }
}
function handleVrAutoRotateClick(): void {
  autoRotate = !autoRotate;
  panelBridge.emit("settings:update", { key: "autoRotate", value: autoRotate });
}
</script>
<div class="graph3d-host">
<Graph3DViewport
  bind:container
  {showFpsOverlay}
  {renderFps} {frameTime}
  entityCount={entities.length} connectionCount={connections.length} particleCount={motionEffects.length} {presentMode}
  {barsMode} {isVRActive} {tooltip} {dualTooltip}
  scaleRuler={stageScaleRuler}
  runtimeScope={$runtimeGraphScope} runtimeScopeOptions={graphRuntimeOptions} canonicity={$runtimeGraphCanonicity} sourceCount={mergedRuntimeGraph.sources.length}
  desyncCount={graphDesyncCount} projectionError={graphProjectionError} runtimeNodeLabels={mergedRuntimeGraph.nodes.map((node) => node.selected.label)} timelineRuntimeId={$networkMachineRuntime.selectedStep?.activeRuntimeId ?? ''}
  timelineRuntimeColor={$networkMachineRuntime.selectedStep?.activeRuntimeColor ?? ''} timelineHeight={$networkMachineRuntime.selectedStep?.event.height ?? 0} timelineTimestamp={$networkMachineRuntime.selectedStep?.event.timestamp ?? 0}
  onRuntimeScopeChange={(scope) => { void selectGraphRuntimeScope(scope).catch(reportGraphInitError); }}
  onCanonicityChange={selectGraphCanonicity}
  inspectorOpen={inspectorOpen}
  inspectorTitle={inspectorTitle}
  inspectorReserves={inspectorReserves}
  inspectorAccounts={inspectorRcpanAccounts}
  totalRcpanCount={allRcpanAccounts.length}
  inspectorTokenOf={inspectorTokenOf}
  {canOpenSelectedWallet}
  {activeDemoTrail}
  demoTrailOptions={DEMO_STORY.map((item, idx) => ({ value: item.trail, label: `${idx + 1}. ${item.title}` }))}
  onOpenSelectedWallet={handleOpenSelectedWallet}
  onCloseInspector={handleCloseInspector}
  onToggleAllRcpan={handleToggleAllRcpan}
  onFitCamera={handleFitCamera}
  onLoadDemoTrail={(slug) => { void handleLoadDemoTrail(slug).catch(reportGraphInitError); }}
  onOpenPresentMode={handleOpenPresentMode}
  {toggleBarsMode} {handleVrPaymentClick} {handleVrAutoRotateClick} {exitVR}
/>
</div>

<style>
  .graph3d-host {
    position: relative;
    width: 100%;
    height: 100%;
    overflow: hidden;
  }
</style>
