import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { ClockSynchronizer, type PingSample } from '../clockSync';
import {
  RevisionGuard,
  computeAdaptiveScheduleWindowMs,
  createEventId,
  predictHostPosition,
} from '../syncProtocol';
import { WatchPartyRoomEngine } from '../roomEngine';
import { decideDriftAction, computeAdaptiveRunwaySec } from '../driftCorrection';
import { VidCorePlayerAdapter, parseVidCoreMessagePayload } from '../playerAdapter';
import { PlaybackSyncController } from '../playbackSync';
import { SyncMetricsTracker } from '../syncMetrics';
import type { RoomMediaState } from '../../../types/watchParty';

function waitMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

test('1-5, 10-12: Room engine handles join, play, pause, rapid seeks, duplicates, and stale heartbeats', () => {
  const engine = new WatchPartyRoomEngine();
  let t = 1_000_000;
  const room = engine.createRoom(
    'ROOM01',
    'host-1',
    'Host',
    { tmdbId: '550', type: 'movie', title: 'Fight Club', hostTime: 0, playing: false },
    t
  );
  assert.equal(room.state.revision, 1);

  // Add second participant so adaptive scheduling uses multi-client coordination
  room.members.push({ id: 'guest-1', name: 'Guest', isHost: false, joinedAt: t });
  engine.recordSocketTelemetry('ROOM01', 'sock-host', { rttMs: 40, prepMs: 250 });
  engine.recordSocketTelemetry('ROOM01', 'sock-guest', { rttMs: 120, prepMs: 320 });

  // Host play -> adaptive startAt (much less than old hardcoded 1800ms on low-RTT room)
  t += 100;
  const playRes = engine.applyHostPlayback(
    'ROOM01',
    'host-1',
    { action: 'play', time: 12, eventId: 'evt-play-1' },
    'sock-host',
    t
  );
  assert.equal(playRes.ok, true);
  if (!playRes.ok) return;
  assert.equal(playRes.broadcastScope, 'all');
  assert.equal(playRes.event.revision, 2);
  assert.ok(playRes.event.startAt && playRes.event.startAt > t);
  assert.ok((playRes.event.scheduleWindowMs ?? 0) < 1200, 'Expected adaptive window < 1200ms on low RTT');

  // Duplicate eventId rejected
  const dupRes = engine.applyHostPlayback(
    'ROOM01',
    'host-1',
    { action: 'play', time: 12, eventId: 'evt-play-1' },
    'sock-host',
    t + 5
  );
  assert.equal(dupRes.ok, false);

  // Stale heartbeat while scheduled startAt is still pending in the future is rejected
  const stalePendingHb = engine.applyHostTime(
    'ROOM01',
    'host-1',
    { hostTime: 11.9, playing: false, sampleAgeMs: 10 },
    'sock-host',
    t + 50
  );
  assert.equal(stalePendingHb.ok, false);

  // Rapid consecutive seeks
  t += 900;
  const s1 = engine.applyHostPlayback('ROOM01', 'host-1', { action: 'seek', time: 45, eventId: 's1' }, 'sock-host', t);
  const s2 = engine.applyHostPlayback('ROOM01', 'host-1', { action: 'seek', time: 90, eventId: 's2' }, 'sock-host', t + 40);
  const s3 = engine.applyHostPlayback('ROOM01', 'host-1', { action: 'seek', time: 150, eventId: 's3' }, 'sock-host', t + 80);
  assert.equal(s1.ok && s2.ok && s3.ok, true);
  if (s3.ok) {
    assert.equal(s3.event.revision, 5);
    assert.equal(room.state.hostTime, 150);
  }

  // Host pause executes immediately without scheduled future startAt
  t += 1000;
  const pauseRes = engine.applyHostPlayback(
    'ROOM01',
    'host-1',
    { action: 'pause', time: 151.2, eventId: 'p1', sampleAgeMs: 25 },
    'sock-host',
    t
  );
  assert.equal(pauseRes.ok, true);
  if (pauseRes.ok) {
    assert.equal(pauseRes.broadcastScope, 'others');
    assert.equal(pauseRes.event.playing, false);
    assert.equal(pauseRes.event.startAt, undefined);
  }

  // Stale heartbeat sampled before the pause mutation is rejected
  const stalePrePauseHb = engine.applyHostTime(
    'ROOM01',
    'host-1',
    { hostTime: 150.5, playing: true, sampleAgeMs: 500 },
    'sock-host',
    t + 50
  );
  assert.equal(stalePrePauseHb.ok, false);

  // Non-host cannot emit host_playback
  const guestHijack = engine.applyHostPlayback(
    'ROOM01',
    'guest-1',
    { action: 'play', time: 999 },
    'sock-guest',
    t + 100
  );
  assert.equal(guestHijack.ok, false);

  // RevisionGuard rejects out-of-order and duplicate client revisions
  const guard = new RevisionGuard();
  assert.equal(guard.accept(5, 'e5'), true);
  assert.equal(guard.accept(4, 'e4'), false); // out-of-order older revision
  assert.equal(guard.accept(5, 'e5'), false); // duplicate eventId
  assert.equal(guard.accept(6, 'e6'), true);
});

test('6, 13, 15: Late participant joining & varying clock offsets/RTTs stay synchronized within <= 150ms', () => {
  // Server true timeline: movie playing since T=1000s at 20.0s
  const serverStart = 2_000_000;
  const serverState: RoomMediaState = {
    tmdbId: '100',
    type: 'movie',
    season: 1,
    episode: 1,
    server: 'server2',
    title: 'Test Movie',
    hostTime: 20,
    playing: true,
    updatedAt: serverStart,
    revision: 4,
    duration: 3600,
  };

  // Test across different client clock offsets (-45s, +12s, +1200ms) and RTTs (50ms, 100ms, 250ms, 500ms)
  const profiles = [
    { name: 'fast-ahead-clock', trueClockSkewMs: +12_000, rttMs: 50 },
    { name: 'slow-behind-clock', trueClockSkewMs: -45_000, rttMs: 100 },
    { name: 'jittery-250ms', trueClockSkewMs: +1_200, rttMs: 250 },
    { name: 'high-rtt-500ms', trueClockSkewMs: -3_500, rttMs: 500 },
  ];

  for (const p of profiles) {
    let perfNow = 10_000;
    const trueServerNow = serverStart + 35_000; // 35s later => true host time is 55.0s
    const localWallNow = () => trueServerNow + p.trueClockSkewMs + (perfNow - 10_000);
    const sync = new ClockSynchronizer(() => perfNow, localWallNow);

    // Simulate 6 calibration pings with jitter
    const samples: PingSample[] = [0, 35, 10, 90, 5, 15].map((jitter, i) => {
      perfNow += 20;
      const rtt = p.rttMs + jitter;
      const serverAtRecv = trueServerNow + (perfNow - 10_000) - rtt / 2;
      const offsetMs = serverAtRecv + rtt / 2 - localWallNow();
      return { offsetMs, rttMs: rtt, recordedAtPerfMs: perfNow };
    });

    const est = sync.applyCalibrationBurst(samples);
    assert.equal(est.calibrated, true);

    // Passive noisy serverNow arrival must NOT create upward ratchet bias
    for (let k = 0; k < 10; k++) {
      perfNow += 50;
      sync.observePassiveServerNow(trueServerNow + (perfNow - 10_000) - p.rttMs / 2);
    }

    perfNow += 5000; // 5s monotonic elapsed
    const expectedHost = predictHostPosition(serverState, sync.getEstimatedServerNow());
    const trueHostAtInstant = 20 + (trueServerNow + (perfNow - 10_000) - serverStart) / 1000;
    const errorSec = Math.abs(expectedHost - trueHostAtInstant);

    assert.ok(
      errorSec < 0.08,
      `${p.name} clock prediction error too large: ${errorSec.toFixed(4)}s`
    );
  }
});

test('8-9: Buffering awareness, status timeouts, and adaptive runway sizing', () => {
  // Small drift -> no seek
  assert.deepEqual(
    decideDriftAction({ driftSec: 0.45, hostPlaying: true, ownPlaying: true, isBuffering: false, reason: 'drift' }, 100),
    { kind: 'none' }
  );

  // Large drift while buffering -> wait instead of piling seeks
  assert.deepEqual(
    decideDriftAction({ driftSec: 2.4, hostPlaying: true, ownPlaying: true, isBuffering: true, reason: 'drift' }, 100),
    { kind: 'wait_buffering' }
  );

  // Explicit manual resync still forces preroll_seek even if buffering
  assert.deepEqual(
    decideDriftAction({ driftSec: 2.4, hostPlaying: true, ownPlaying: true, isBuffering: true, reason: 'resync' }, 100),
    { kind: 'preroll_seek' }
  );

  // Paused host -> immediate pause_seek
  assert.deepEqual(
    decideDriftAction({ driftSec: 3.1, hostPlaying: false, ownPlaying: true, isBuffering: false, reason: 'host_pause' }, 80),
    { kind: 'pause_seek', targetTime: 80 }
  );

  // Adaptive schedule windows scale across 50ms -> 500ms RTT
  const fastWindow = computeAdaptiveScheduleWindowMs({
    action: 'play',
    resultingPlaying: true,
    maxMemberRttMs: 50,
    expectedPlayerPrepMs: 250,
    memberCount: 2,
  });
  const slowWindow = computeAdaptiveScheduleWindowMs({
    action: 'play',
    resultingPlaying: true,
    maxMemberRttMs: 500,
    expectedPlayerPrepMs: 800,
    memberCount: 2,
  });
  assert.ok(fastWindow < 750, `Expected fastWindow < 750ms, got ${fastWindow}`);
  assert.ok(slowWindow > fastWindow && slowWindow <= 2200, `Unexpected slowWindow=${slowWindow}`);

  // Adaptive runway widens cleanly on retries
  const r0 = computeAdaptiveRunwaySec(0.9, 60, 0);
  const r1 = computeAdaptiveRunwaySec(0.9, 60, 1);
  assert.ok(r0 >= 1.2 && r0 < 2.2);
  assert.ok(r1 > r0);
});

test('VidCorePlayerAdapter validates origin + source window, coalesces getStatus, and handles timeouts', async () => {
  const prevWindow = (globalThis as any).window;
  const listeners = new Set<(ev: any) => void>();
  const postedMessages: Array<{ payload: any; origin: string }> = [];

  const mockIframeWin = {
    postMessage(payload: any, origin: string) {
      postedMessages.push({ payload, origin });
    },
  } as unknown as Window;

  const evilWin = {} as Window;

  (globalThis as any).window = {
    addEventListener(_type: string, fn: (ev: any) => void) {
      listeners.add(fn);
    },
    removeEventListener(_type: string, fn: (ev: any) => void) {
      listeners.delete(fn);
    },
  };

  try {
    const metrics = new SyncMetricsTracker();
    const events: any[] = [];
    const adapter = new VidCorePlayerAdapter({
      origin: 'https://vidcore.io',
      getIframeWindow: () => mockIframeWin,
      isEnabled: () => true,
      metrics,
      onEvent: (ev) => events.push(ev),
    });
    const detach = adapter.attach();

    // 1. Overlapping getStatus calls coalesce into a single postMessage
    const p1 = adapter.getStatus(500);
    const p2 = adapter.getStatus(500);
    assert.equal(postedMessages.length, 1);

    // 2. Spoofed origin or wrong source window must be ignored
    for (const fn of listeners) {
      fn({ origin: 'https://evil.example', source: mockIframeWin, data: { event: 'playerstatus', currentTime: 999 } });
      fn({ origin: 'https://vidcore.io', source: evilWin, data: { event: 'playerstatus', currentTime: 999 } });
    }
    assert.equal(events.length, 0);

    // 3. Valid VidCore response resolves both coalesced callers
    for (const fn of listeners) {
      fn({
        origin: 'https://vidcore.io',
        source: mockIframeWin,
        data: { type: 'PLAYER_EVENT', data: { event: 'playerstatus', currentTime: 42.5, playing: true } },
      });
    }
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1?.currentTime, 42.5);
    assert.equal(r2?.currentTime, 42.5);

    // 4. Timeout returns null cleanly and increments statusTimeouts metric
    const timedOut = await adapter.getStatus(160);
    assert.equal(timedOut, null);
    assert.equal(metrics.getSnapshot().vidcore.statusTimeouts, 1);

    // 5. Programmatic pause consumes its echo while subsequent user play is recognized immediately
    adapter.pause();
    for (const fn of listeners) {
      fn({ origin: 'https://vidcore.io', source: mockIframeWin, data: { type: 'pause', currentTime: 43 } });
      fn({ origin: 'https://vidcore.io', source: mockIframeWin, data: { type: 'play', currentTime: 43 } });
    }
    const pauseEv = events.find((e) => e.name === 'pause');
    const playEv = events.find((e) => e.name === 'play');
    assert.equal(pauseEv?.isProgrammatic, true);
    assert.equal(playEv?.isProgrammatic, false);

    // Payload parser sanity
    assert.equal(parseVidCoreMessagePayload('not-json'), null);
    assert.equal(parseVidCoreMessagePayload({ event: 'playerstatus', currentTime: 10 })?.name, 'playerstatus');

    detach();
  } finally {
    (globalThis as any).window = prevWindow;
  }
});

test('1-7, 14, 16 + Simulated Delays (50/100/250/500ms + jitter + disconnect): Socket.IO Watch Party integration', async () => {
  const engine = new WatchPartyRoomEngine();
  const httpServer = http.createServer();
  const io = new SocketIOServer(httpServer, { transports: ['websocket'] });

  // Simple simulated network delay + jitter helper on server event forwarding
  let simulatedExtraDelayMs = 0;
  let simulatedJitterMs = 0;
  const withNetSim = (fn: () => void) => {
    const jitter = simulatedJitterMs > 0 ? Math.floor(Math.random() * simulatedJitterMs) : 0;
    const total = simulatedExtraDelayMs + jitter;
    if (total <= 0) fn();
    else setTimeout(fn, total);
  };

  io.on('connection', (socket) => {
    const clientId = String(socket.handshake.auth?.clientId || socket.id);
    const memberName = String(socket.handshake.auth?.memberName || clientId);

    socket.on('create_room', (payload, cb) => {
      const room = engine.createRoom('PARTY1', clientId, memberName, payload?.state, Date.now());
      socket.join('PARTY1');
      cb?.({ ok: true, room: { ...room, serverNow: Date.now() } });
    });

    socket.on('join_room', (payload, cb) => {
      const room = engine.rooms.get(String(payload?.roomId || ''));
      if (!room) return cb?.({ ok: false, error: 'Not found' });
      if (!room.members.some((m) => m.id === clientId)) {
        room.members.push({ id: clientId, name: memberName, isHost: false, joinedAt: Date.now() });
      }
      socket.join(room.roomId);
      const snap = { ...room, serverNow: Date.now() };
      io.to(room.roomId).emit('room_state', snap);
      cb?.({ ok: true, room: snap });
    });

    socket.on('time_ping', (arg1, arg2) => {
      const cb = typeof arg1 === 'function' ? arg1 : arg2;
      withNetSim(() => cb?.({ serverNow: Date.now() }));
    });

    socket.on('sync_telemetry', (payload) => {
      engine.recordSocketTelemetry(payload.roomId, socket.id, payload);
    });

    socket.on('host_playback', (payload, cb) => {
      withNetSim(() => {
        const res = engine.applyHostPlayback(payload.roomId, clientId, payload, socket.id, Date.now());
        if (res.ok === false) return cb?.({ ok: false, reason: res.reason });
        if (res.broadcastScope === 'all') io.to(payload.roomId).emit('host_playback', res.event);
        else socket.to(payload.roomId).emit('host_playback', res.event);
        cb?.({ ok: true, event: res.event });
      });
    });

    socket.on('host_time', (payload) => {
      withNetSim(() => {
        const res = engine.applyHostTime(payload.roomId, clientId, payload, socket.id, Date.now());
        if (!res.ok) return;
        socket.to(payload.roomId).emit('host_time', res.payload);
      });
    });

    socket.on('get_room_state', (payload, cb) => {
      const room = engine.rooms.get(payload.roomId);
      if (!room) return cb?.({ ok: false });
      cb?.({ ok: true, state: room.state, serverNow: Date.now() });
    });

    socket.on('disconnect', () => {
      engine.removeSocketTelemetry('PARTY1', socket.id);
      const room = engine.rooms.get('PARTY1');
      if (room && room.hostId === clientId && socket.handshake.auth?.allowHostTransfer) {
        const idx = room.members.findIndex((m) => m.id === clientId);
        if (idx !== -1) room.members.splice(idx, 1);
        if (room.members.length > 0) {
          room.members[0].isHost = true;
          room.hostId = room.members[0].id;
          io.to('PARTY1').emit('room_state', { ...room, serverNow: Date.now() });
        }
      }
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const addr = httpServer.address() as { port: number };
  const url = `http://127.0.0.1:${addr.port}`;

  const connectClient = (clientId: string, allowHostTransfer = false): Promise<ClientSocket> =>
    new Promise((resolve) => {
      const s = ioClient(url, {
        transports: ['websocket'],
        auth: { clientId, memberName: clientId, allowHostTransfer },
      });
      s.on('connect', () => resolve(s));
    });

  const hostSock = await connectClient('host-A', true);
  const guestSock = await connectClient('guest-B', false);

  try {
    // 1. Two participants join same room
    const created: any = await new Promise((r) =>
      hostSock.emit('create_room', { state: { tmdbId: '550', type: 'movie', title: 'Fight Club', hostTime: 10 } }, r)
    );
    assert.equal(created.ok, true);

    const joined: any = await new Promise((r) =>
      guestSock.emit('join_room', { roomId: 'PARTY1' }, r)
    );
    assert.equal(joined.ok, true);
    assert.equal(joined.room.members.length, 2);

    // Calibrate guest clock across 50ms, 100ms, 250ms, 500ms + jitter
    for (const [delay, jitter] of [[50, 15], [100, 25], [250, 40], [500, 60]] as const) {
      simulatedExtraDelayMs = delay;
      simulatedJitterMs = jitter;

      const samples: PingSample[] = [];
      for (let i = 0; i < 5; i++) {
        const sent = performance.now();
        const res: any = await new Promise((r) => hostSock.emit('time_ping', r));
        const recvPerf = performance.now();
        const rttMs = recvPerf - sent;
        samples.push({
          offsetMs: res.serverNow + rttMs / 2 - Date.now(),
          rttMs,
          recordedAtPerfMs: recvPerf,
        });
      }
      const clock = new ClockSynchronizer();
      const est = clock.applyCalibrationBurst(samples);
      assert.ok(est.rttMs >= delay * 0.8, `Expected RTT >= ${delay * 0.8}ms, got ${est.rttMs}`);

      guestSock.emit('sync_telemetry', { roomId: 'PARTY1', rttMs: est.rttMs, prepMs: 300 });
      await waitMs(25);

      const pbAck: any = await new Promise((r) =>
        hostSock.emit('host_playback', {
          roomId: 'PARTY1',
          action: 'play',
          time: 30,
          eventId: createEventId('pb'),
        }, r)
      );
      assert.equal(pbAck.ok, true);
      assert.ok(pbAck.event.startAt > pbAck.event.serverNow);
    }

    // Reset simulated latency for reconnection & host transfer checks
    simulatedExtraDelayMs = 0;
    simulatedJitterMs = 0;

    // 7. Participant reconnection fetches latest authoritative room state
    const guestEvents: any[] = [];
    guestSock.on('host_playback', (ev) => guestEvents.push(ev));
    guestSock.disconnect();
    await waitMs(40);

    await new Promise((r) =>
      hostSock.emit('host_playback', { roomId: 'PARTY1', action: 'seek', time: 240, eventId: createEventId('pb') }, r)
    );
    guestSock.connect();
    await new Promise<void>((r) => (guestSock.connected ? r() : guestSock.once('connect', () => r())));
    const rejoined: any = await new Promise((r) =>
      guestSock.emit('join_room', { roomId: 'PARTY1' }, r)
    );
    assert.equal(rejoined.ok, true);
    const latestState: any = await new Promise((r) =>
      guestSock.emit('get_room_state', { roomId: 'PARTY1' }, r)
    );
    assert.equal(latestState.ok, true);
    assert.equal(latestState.state.hostTime, 240);

    // 14. Different player initialization times using PlaybackSyncController late-catchup
    const metrics = new SyncMetricsTracker();
    let fakePlayerTime = 0;
    let fakePlaying = false;
    const mockAdapter = {
      pause() { fakePlaying = false; },
      play() { fakePlaying = true; },
      seekTo(s: number) { fakePlayerTime = s; },
      suppressHostEventsForMs() {},
      isBuffering() { return false; },
      async getStatus() { return { currentTime: fakePlayerTime, playing: fakePlaying, capturedPerfMs: performance.now() }; },
      async waitForSeekLanding(t: number) { fakePlayerTime = t; return { landed: true, actualTime: t, elapsedMs: 120 }; },
    } as unknown as VidCorePlayerAdapter;

    const nowMs = Date.now();
    const ctrl = new PlaybackSyncController(mockAdapter, metrics, {
      getRoomState: () => latestState.state,
      fetchLatestRoomState: async () => latestState.state,
      getEstimatedServerNow: () => nowMs,
      getExpectedHostTime: (st) => predictHostPosition(st, nowMs),
      getNetworkRttMs: () => 80,
      serverToLocalWallMs: (s) => s,
      onProgressUpdate: () => {},
      onSyncStatusChange: () => {},
      onStartingTogetherChange: () => {},
      onDivergedChange: () => {},
      onOutOfSyncChange: () => {},
      onTriggerIframeReload: () => {},
    });

    // Late startAt already 600ms in the past -> compensates elapsed time immediately
    ctrl.handleScheduledPlaybackEvent(
      {
        action: 'play',
        time: 240,
        playing: true,
        updatedAt: nowMs - 600,
        startAt: nowMs - 600,
        serverNow: nowMs,
        revision: 99,
      },
      false
    );
    assert.equal(fakePlaying, true);
    assert.ok(fakePlayerTime >= 240.6, `Expected compensated catchup >= 240.6, got ${fakePlayerTime}`);
    ctrl.destroy();

    // 16. Host disconnection transfers host role cleanly to remaining member
    const transferPromise = new Promise<any>((resolve) => {
      guestSock.on('room_state', (r) => {
        if (r.hostId === 'guest-B') resolve(r);
      });
    });
    hostSock.disconnect();
    const transferredRoom = await transferPromise;
    assert.equal(transferredRoom.hostId, 'guest-B');
    assert.equal(transferredRoom.members[0].isHost, true);
  } finally {
    hostSock.disconnect();
    guestSock.disconnect();
    io.close();
    httpServer.closeAllConnections?.();
    httpServer.close();
  }
});
