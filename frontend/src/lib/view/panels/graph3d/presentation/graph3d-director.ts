/**
 * Where the viewer stands. The network lies on a table (x to the right, y away from the
 * viewer, z up) and is looked at from the front, down onto it. `frameTable` is the only place
 * that decides how far away: every opening shot, cue and "Fit" agree on it.
 */

import * as THREE from 'three';
import type { NetworkMachineCameraCue } from '#lib/network3d/networkMachine.ts';
import type { StageWindow } from '#lib/network3d/model/graphLabels.ts';

export type CameraShot = { position: THREE.Vector3; target: THREE.Vector3; fov: number };

export type CameraTween = { from: CameraShot; to: CameraShot; startMs: number; durationMs: number };

/** `inside` decides how near the camera stands; of `around` it shows as much as still fits. */
export type Subject = { inside: readonly THREE.Vector3[]; around: readonly THREE.Vector3[] };

export const TABLE_UP = new THREE.Vector3(0, 0, 1);

/** `turned`: on an upright screen a wide network is seen from its end, so it runs down the screen. */
export type TableSide = { turned: boolean };

/** A long lens: equal amounts look equal wherever they lie on the table. */
export const LENS_DEGREES = 14;

const ELEVATION = { front: THREE.MathUtils.degToRad(44), turned: THREE.MathUtils.degToRad(58) };

export const tableSide = (positions: readonly THREE.Vector3[], aspect: number): TableSide => {
  const size = new THREE.Box3().setFromPoints([...positions]).getSize(new THREE.Vector3());
  return { turned: aspect < 1 && size.x > size.y };
};

/** From the table toward the viewer. */
export const viewDirection = ({ turned }: TableSide): THREE.Vector3 => {
  const elevation = turned ? ELEVATION.turned : ELEVATION.front;
  const level = Math.cos(elevation);
  return turned ? new THREE.Vector3(level, 0, Math.sin(elevation)) : new THREE.Vector3(0, -level, Math.sin(elevation));
};

export const shotFromCameraCue = (cue: NetworkMachineCameraCue, currentFov: number): CameraShot => ({
  position: new THREE.Vector3(cue.position.x, cue.position.y, cue.position.z),
  target: new THREE.Vector3(cue.target.x, cue.target.y, cue.target.z),
  fov: cue.fov ?? currentFov,
});

/** Closer than a viewer could tell apart: no reason to move the camera. */
export const sameShot = (a: CameraShot, b: CameraShot): boolean => {
  const near = a.position.distanceTo(a.target) * 0.004;
  return a.position.distanceTo(b.position) < near && a.target.distanceTo(b.target) < near && Math.abs(a.fov - b.fov) < 0.01;
};

export const currentCameraShot = (camera: THREE.PerspectiveCamera, target: THREE.Vector3): CameraShot => ({
  position: camera.position.clone(),
  target: target.clone(),
  fov: camera.fov,
});

/**
 * The nearest shot along `direction` that keeps the subject inside the free part of the canvas,
 * with `room` around it for words. Perspective makes near points wider than far ones, so the
 * aim is corrected from the projected outline instead of the box centre.
 */
export const frameTable = (
  { inside, around }: Subject,
  fov: number,
  direction: THREE.Vector3,
  canvas: { width: number; height: number },
  window: StageWindow,
  room: StageWindow,
): CameraShot | null => {
  if (inside.length === 0 || canvas.height <= 0) return null;
  const toward = direction.clone().normalize();
  const right = new THREE.Vector3().crossVectors(TABLE_UP, toward).normalize();
  const up = new THREE.Vector3().crossVectors(toward, right);
  const perPixel = (2 * Math.tan(THREE.MathUtils.degToRad(fov) / 2)) / canvas.height;
  const reach = {
    x: (perPixel * Math.max(1, window.right - window.left - room.left - room.right)) / 2,
    y: (perPixel * Math.max(1, window.bottom - window.top - room.top - room.bottom)) / 2,
  };
  const aside = { x: (perPixel * (room.left - room.right)) / 2, y: (perPixel * (room.bottom - room.top)) / 2 };
  const target = new THREE.Box3().setFromPoints([...inside]).getCenter(new THREE.Vector3());
  const seenFrom = (points: readonly THREE.Vector3[]) => points.map((point) => {
    const offset = point.clone().sub(target);
    return { x: offset.dot(right), y: offset.dot(up), nearer: offset.dot(toward) };
  });
  const outlineOf = (points: readonly THREE.Vector3[], away: number): THREE.Box2 => (
    new THREE.Box2().setFromPoints(seenFrom(points).map(({ x, y, nearer }) => new THREE.Vector2(x, y).divideScalar(Math.max(1e-3, away - nearer))))
  );
  let distance = Math.max(...seenFrom(inside).map(({ x, y, nearer }) => nearer + Math.max(Math.abs(x) / reach.x, Math.abs(y) / reach.y)));
  for (let pass = 0; pass < 8; pass += 1) {
    const subject = outlineOf(inside, distance);
    const size = subject.getSize(new THREE.Vector2());
    const middle = subject.getCenter(new THREE.Vector2());
    const spare = new THREE.Vector2(Math.max(0, reach.x - size.x / 2), Math.max(0, reach.y - size.y / 2));
    const lean = outlineOf([...inside, ...around], distance).getCenter(new THREE.Vector2()).sub(middle).clamp(spare.clone().negate(), spare);
    target.addScaledVector(right, (middle.x + lean.x - aside.x) * distance).addScaledVector(up, (middle.y + lean.y - aside.y) * distance);
    distance *= Math.max(size.x / (2 * reach.x), size.y / (2 * reach.y));
  }
  return { position: target.clone().addScaledVector(toward, distance), target, fov };
};

/** Puts the middle of the free part of the canvas on the camera's axis. */
export const aimAtWindow = (camera: THREE.PerspectiveCamera, canvas: { width: number; height: number }, window: StageWindow): void => {
  camera.aspect = canvas.width / canvas.height;
  camera.setViewOffset(
    canvas.width, canvas.height,
    (canvas.width - window.left - window.right) / 2, (canvas.height - window.top - window.bottom) / 2,
    canvas.width, canvas.height,
  );
  camera.updateProjectionMatrix();
};

const easeInOutCubic = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/** Applies the tween at `nowMs` to camera and orbit target. Returns true once it has landed. */
export const advanceCameraTween = (
  tween: CameraTween,
  nowMs: number,
  camera: THREE.PerspectiveCamera,
  target: THREE.Vector3,
): boolean => {
  const raw = Math.min(1, Math.max(0, (nowMs - tween.startMs) / tween.durationMs));
  const t = easeInOutCubic(raw);
  camera.position.lerpVectors(tween.from.position, tween.to.position, t);
  target.lerpVectors(tween.from.target, tween.to.target, t);
  const fov = tween.from.fov + (tween.to.fov - tween.from.fov) * t;
  if (Math.abs(camera.fov - fov) > 1e-6) {
    camera.fov = fov;
    camera.updateProjectionMatrix();
  }
  return raw >= 1;
};
