import test from 'node:test';
import assert from 'node:assert/strict';
import { TargetTracker, type TargetPose } from '../src/targetTracker.ts';
import { BarrierGate } from '../src/barrierGate.ts';

function makePose(overrides: Partial<TargetPose> = {}): TargetPose {
  return {
    timestampMs: 1000,
    yawDeg: 0,
    pitchDeg: 0,
    pxPerDeg: 10,
    headX: 500,
    headY: 220,
    headRadius: 28,
    torsoTopX: 500,
    torsoTopY: 280,
    torsoBottomX: 500,
    torsoBottomY: 420,
    torsoRadius: 34,
    confidence: 0.9,
    ...overrides,
  };
}

test('TargetTracker registers HEAD and TORSO hits and respects obstacleBlocked + 380ms grace', () => {
  const tracker = new TargetTracker();
  tracker.pushDetection(makePose({ timestampMs: 1000 }));

  const headHit = tracker.checkHit(500, 220, 0, 0, 1100, false, 1);
  assert.equal(headHit.hit, true);
  assert.equal(headHit.zone, 'HEAD');

  const torsoHit = tracker.checkHit(500, 350, 0, 0, 1150, false, 1);
  assert.equal(torsoHit.hit, true);
  assert.equal(torsoHit.zone, 'TORSO');

  const blocked = tracker.checkHit(500, 350, 0, 0, 1150, true, 1);
  assert.equal(blocked.hit, false);
  assert.equal(blocked.zone, null);

  const expired = tracker.checkHit(500, 350, 0, 0, 1450, false, 1);
  assert.equal(expired.hit, false);
});

test('TargetTracker compensates for gyro yaw/pitch deltas and ADS zoom', () => {
  const tracker = new TargetTracker();
  tracker.pushDetection(
    makePose({
      timestampMs: 2000,
      yawDeg: 0,
      pitchDeg: 0,
      pxPerDeg: 10,
      headX: 550,
      headY: 300,
    }),
  );

  // Turning right by +5 deg shifts a world-locked target left by 50px (550 -> 500)
  const compensatedHit = tracker.checkHit(500, 300, 5, 0, 2050, false, 1);
  assert.equal(compensatedHit.hit, true);
  assert.equal(compensatedHit.zone, 'HEAD');

  // With 1.55x ADS zoom, gyro delta is scaled by 1 / 1.55 and target offset is scaled by 1.55
  // At +12 deg: 500 + (550 - 500)*1.55 - (12 / 1.55)*10 ≈ 500.08 (dead center on head)
  const scopedHit = tracker.checkHit(500, 300, 12, 0, 2050, false, 1.55);
  assert.equal(scopedHit.hit, true);
  assert.equal(scopedHit.zone, 'HEAD');

  // At +25 deg, target shifts well past the zoomed head/torso radius
  const scopedMiss = tracker.checkHit(500, 300, 25, 0, 2050, false, 1.55);
  assert.equal(scopedMiss.hit, false);
});

test('BarrierGate ignores 1-frame dip but blocks after 2 occluded frames and expires cache after 200ms', () => {
  const gate = new BarrierGate();
  gate.updateFromVisibility(true, 0.85, 1000);
  assert.equal(gate.isBlocked(1050), false);

  // 1-frame dip should not trigger occlusion
  gate.updateFromVisibility(false, 0.1, 1100);
  assert.equal(gate.isBlocked(1120), false);

  // 2nd consecutive occluded update triggers occlusion
  gate.updateFromVisibility(false, 0.1, 1200);
  assert.equal(gate.isBlocked(1250), true);

  // Cached state expires after 200ms
  assert.equal(gate.isBlocked(1450), false);
});
