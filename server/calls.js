// 대화방 단위 다자간 통화 상태 관리 (메시 방식: 미디어는 참가자끼리 직접 연결)
//
// 흐름
//   1) A 가 call-start  -> 통화 생성, A 참가. 다른 멤버에게 call-ring (접속 중이면 WebSocket,
//      앱이 꺼져 있거나 백그라운드면 푸시). 접속이 끊겨도 벨은 계속 울린다(푸시로 받을 수 있도록)
//   2) B 가 call-join   -> B 에게 call-joined(기존 참가자 목록), 기존 참가자에게 call-peer-joined
//      새로 들어온 B 가 기존 참가자 각각에게 offer 를 보낸다 (동시 offer 충돌 방지)
//   3) rtc(offer/answer/ice) 는 같은 통화의 참가자끼리만 중계
//   4) call-leave / 연결 끊김 -> call-peer-left. 참가자가 1명만 남으면(2명 이상이었던 적이 있을 때) 통화 종료
//
// 한 사용자가 여러 기기(휴대폰, PC)로 동시에 접속할 수 있다.
//   - 벨(call-ring)과 통화 상태(call-state)는 그 사용자의 모든 기기로 보낸다
//   - 통화에는 기기 하나만 참가한다. 참가 중인 기기(connId)로만 call-joined/peer/rtc 를 보낸다
//   - 한 기기에서 받거나 거절하면 다른 기기의 벨은 멈춘다 (call-ended answered_elsewhere / declined)
//
// 회의방(room.meeting)은 통화를 시작해도 벨이 울리지 않고, 참가자가 모두 나갈 때까지 계속된다.

export const MAX_VIDEO_PARTICIPANTS = 6;
export const MAX_AUDIO_PARTICIPANTS = 8;
const RING_TIMEOUT_MS = 45_000;

export class CallHub {
  /**
   * @param {{
   *   store: import('./chat.js').ChatStore,
   *   sendTo: (userId: string, msg: object) => void,          그 사용자의 모든 기기
   *   sendToConn: (connId: string, msg: object) => void,      기기 하나
   *   sendToOthers: (userId: string, exceptConnId: string, msg: object) => void,
   *   isOnline: (userId: string) => boolean,
   *   postSystemMessage: (roomId: number, text: string) => void,
   *   shouldPush?: (userId: string, kind: 'call'|'message') => boolean,
   *   push?: (userId: string, data: object, opts?: {ttlSec?: number}) => void,
   *   log?: (...a: any[]) => void,
   * }} deps
   */
  constructor(deps) {
    this.d = deps;
    this.log = deps.log ?? (() => {});
    this.shouldPush = deps.shouldPush ?? (() => false);
    this.push = deps.push ?? (() => {});
    /** roomId -> call */
    this.calls = new Map();
    /** userId -> roomId (참가 중인 통화) */
    this.userCall = new Map();
  }

  /** 방의 진행 중인 통화 요약 (대화방 목록/화면용) */
  stateOf(roomId) {
    const c = this.calls.get(Number(roomId));
    if (!c) return null;
    return { callType: c.callType, participants: [...c.participants.keys()], startedAt: c.startedAt };
  }

  /** @param {{id: string, name: string, connId: string}} user  요청한 기기 */
  start(user, roomId, callType) {
    roomId = Number(roomId);
    if (!this.d.store.isMember(roomId, user.id)) return this.error(user, 'not_member', '대화방 멤버가 아닙니다');
    if (this.calls.has(roomId)) return this.join(user, roomId);
    this.leaveCurrent(user.id);

    const room = this.d.store.roomFor(roomId, user.id);
    const call = {
      roomId,
      isGroup: room.isGroup,
      meeting: room.meeting,
      callType: callType === 'audio' ? 'audio' : 'video',
      participants: new Map([[user.id, participant(user)]]),
      ringing: new Set(),
      /** 벨 푸시를 보낸 사용자 (벨이 멈추면 취소 푸시를 보낸다) */
      pushed: new Set(),
      from: { id: user.id, name: user.name },
      startedAt: Date.now(),
      connectedAt: null,
      peak: 1,
      ringTimer: null,
    };
    this.calls.set(roomId, call);
    this.userCall.set(user.id, roomId);
    this.log(`통화 시작: 방 ${roomId} (${call.callType}) by ${user.id}`);

    this.d.sendToConn(user.connId, { type: 'call-joined', roomId, callType: call.callType, participants: [] });
    if (call.meeting) {
      this.d.postSystemMessage(roomId, `${user.name}님이 회의 통화를 시작했습니다`);
      this.broadcastState(roomId);
      return;
    }
    for (const m of room.members) {
      if (m.id === user.id || this.userCall.has(m.id)) continue;
      call.ringing.add(m.id);
      const ring = this.ringFor(call, m.id);
      if (this.d.isOnline(m.id)) this.d.sendTo(m.id, ring);
      if (this.shouldPush(m.id, 'call')) {
        call.pushed.add(m.id);
        this.push(
          m.id,
          { type: 'call', roomId, roomName: ring.roomName, isGroup: call.isGroup, callType: call.callType, fromId: user.id, fromName: user.name, startedAt: call.startedAt },
          { ttlSec: RING_TIMEOUT_MS / 1000 },
        );
      }
    }
    call.ringTimer = setTimeout(() => {
      if (this.calls.get(roomId) === call && call.peak < 2) this.end(call, 'no_answer');
      else this.stopRinging(call);
    }, RING_TIMEOUT_MS);
    this.d.postSystemMessage(roomId, `${user.name}님이 ${call.callType === 'video' ? '영상' : '음성'}통화를 시작했습니다`);
    this.broadcastState(roomId);
  }

  join(user, roomId) {
    roomId = Number(roomId);
    const call = this.calls.get(roomId);
    if (!call) return this.d.sendToConn(user.connId, { type: 'call-ended', roomId, reason: 'not_found' });
    if (!this.d.store.isMember(roomId, user.id)) return this.error(user, 'not_member', '대화방 멤버가 아닙니다');
    const current = call.participants.get(user.id);
    if (current?.connId === user.connId) return;
    const max = call.callType === 'video' ? MAX_VIDEO_PARTICIPANTS : MAX_AUDIO_PARTICIPANTS;
    if (!current && call.participants.size >= max) {
      this.stopRingingFor(call, user.id, 'full');
      return this.d.sendToConn(user.connId, { type: 'call-ended', roomId, reason: 'full' });
    }
    // 다른 기기로 같은 통화에 참가 중이면 그 기기는 통화에서 빠진다
    if (current) {
      this.d.sendToConn(current.connId, { type: 'call-ended', roomId, reason: 'answered_elsewhere' });
    }
    this.leaveCurrent(user.id, { keepCall: !!current });

    const existing = [...call.participants.values()].map(publicUser);
    call.participants.set(user.id, participant(user));
    if (call.ringing.has(user.id)) {
      this.d.sendToOthers(user.id, user.connId, { type: 'call-ended', roomId, reason: 'answered_elsewhere' });
    }
    this.stopRingingFor(call, user.id, 'answered');
    this.userCall.set(user.id, roomId);
    call.peak = Math.max(call.peak, call.participants.size);
    if (!call.connectedAt && call.participants.size >= 2) call.connectedAt = Date.now();
    if (!call.isGroup) this.stopRinging(call);
    this.log(`통화 참가: 방 ${roomId} + ${user.id} (${call.participants.size}명)`);

    this.d.sendToConn(user.connId, { type: 'call-joined', roomId, callType: call.callType, participants: existing });
    for (const p of call.participants.values()) {
      if (p.id !== user.id) this.d.sendToConn(p.connId, { type: 'call-peer-joined', roomId, user: publicUser(user) });
    }
    this.broadcastState(roomId);
  }

  decline(userId, roomId) {
    const call = this.calls.get(Number(roomId));
    if (!call || !call.ringing.has(userId)) return;
    // 다른 기기에서 울리던 벨도 멈춘다
    this.d.sendTo(userId, { type: 'call-ended', roomId: call.roomId, reason: 'declined' });
    this.stopRingingFor(call, userId, 'declined');
    this.log(`통화 거절: 방 ${call.roomId} - ${userId}`);
    // 아무도 받지 않았고 더 이상 벨이 울리는 사람도 없으면 종료
    if (call.peak < 2 && call.ringing.size === 0) this.end(call, 'declined');
  }

  /**
   * 통화 나가기. connId 를 주면 그 기기가 참가 중일 때만 나간다.
   * keepCall: 같은 사용자가 다른 기기로 옮겨 가는 중이라 통화를 끝내지 않는다.
   */
  leave(userId, { connId = null, keepCall = false } = {}) {
    const roomId = this.userCall.get(userId);
    if (roomId === undefined) return;
    const call = this.calls.get(roomId);
    if (connId && call?.participants.get(userId)?.connId !== connId) return;
    this.userCall.delete(userId);
    if (!call) return;
    call.participants.delete(userId);
    this.log(`통화 나감: 방 ${roomId} - ${userId} (${call.participants.size}명)`);
    for (const p of call.participants.values()) this.d.sendToConn(p.connId, { type: 'call-peer-left', roomId, userId });
    if (keepCall) return;

    if (call.participants.size === 0) this.end(call, call.peak < 2 ? 'canceled' : 'ended');
    else if (call.participants.size === 1 && call.peak >= 2 && !call.meeting) this.end(call, 'ended');
    else this.broadcastState(roomId);
  }

  /** 기기 하나가 서버 연결을 잃었을 때. 울리던 벨은 그대로 둔다 (푸시 알림이나 다른 기기로 받을 수 있음) */
  disconnected(userId, connId) {
    this.leave(userId, { connId });
  }

  /** 다시 접속한 기기에 아직 울리고 있는 벨을 다시 보낸다 */
  resendRings(userId, connId) {
    for (const call of this.calls.values()) {
      if (call.ringing.has(userId)) this.d.sendToConn(connId, this.ringFor(call, userId));
    }
  }

  /** 대화방을 나간 사용자 처리 */
  leftRoom(userId, roomId) {
    if (this.userCall.get(userId) === Number(roomId)) this.leave(userId);
    this.decline(userId, roomId);
  }

  relay(user, msg) {
    const roomId = Number(msg.roomId);
    const to = typeof msg.to === 'string' ? msg.to : '';
    if (this.userCall.get(user.id) !== roomId || this.userCall.get(to) !== roomId) return;
    const call = this.calls.get(roomId);
    const target = call?.participants.get(to);
    if (!target || call.participants.get(user.id)?.connId !== user.connId) return;
    if (!['offer', 'answer', 'ice'].includes(msg.kind)) return;
    const out = { type: 'rtc', roomId, from: user.id, kind: msg.kind };
    if (msg.kind === 'ice') {
      if (!msg.candidate || typeof msg.candidate !== 'object') return;
      out.candidate = msg.candidate;
    } else {
      if (typeof msg.sdp !== 'string') return;
      out.sdp = msg.sdp;
    }
    this.d.sendToConn(target.connId, out);
  }

  // ---------------- 내부 ----------------

  leaveCurrent(userId, opts) {
    if (this.userCall.has(userId)) this.leave(userId, opts);
  }

  ringFor(call, userId) {
    const room = this.d.store.roomFor(call.roomId, userId);
    return {
      type: 'call-ring',
      roomId: call.roomId,
      roomName: room?.name ?? '',
      isGroup: call.isGroup,
      callType: call.callType,
      from: call.from.id,
      fromName: call.from.name,
      startedAt: call.startedAt,
    };
  }

  /** 한 사람의 벨을 멈춘다. 벨 푸시를 받았던 기기에는 취소 푸시를 보내 알림을 지운다. */
  stopRingingFor(call, userId, reason) {
    if (!call.ringing.delete(userId)) return;
    if (call.pushed.delete(userId)) {
      this.push(
        userId,
        { type: 'call-cancel', roomId: call.roomId, startedAt: call.startedAt, reason, callType: call.callType, fromName: call.from.name, roomName: this.d.store.roomFor(call.roomId, userId)?.name ?? '' },
        { ttlSec: reason === 'missed' ? 86400 : 300 },
      );
    }
  }

  stopRinging(call) {
    for (const id of [...call.ringing]) {
      this.d.sendTo(id, { type: 'call-ended', roomId: call.roomId, reason: 'answered_elsewhere' });
      this.stopRingingFor(call, id, 'answered_elsewhere');
    }
  }

  end(call, reason) {
    if (this.calls.get(call.roomId) !== call) return;
    clearTimeout(call.ringTimer);
    this.calls.delete(call.roomId);
    for (const p of call.participants.values()) {
      this.userCall.delete(p.id);
      this.d.sendToConn(p.connId, { type: 'call-ended', roomId: call.roomId, reason });
    }
    for (const id of [...call.ringing]) {
      this.d.sendTo(id, { type: 'call-ended', roomId: call.roomId, reason: 'missed' });
      this.stopRingingFor(call, id, 'missed');
    }
    this.log(`통화 종료: 방 ${call.roomId} (${reason})`);

    const kind = call.callType === 'video' ? '영상' : '음성';
    let text;
    if (call.meeting) text = `회의 통화가 종료되었습니다 (${formatDuration(Date.now() - call.startedAt)})`;
    else if (call.connectedAt) text = `${kind}통화가 종료되었습니다 (${formatDuration(Date.now() - call.connectedAt)})`;
    else if (reason === 'declined') text = `${kind}통화를 받지 않았습니다`;
    else if (reason === 'canceled') text = `${kind}통화가 취소되었습니다`;
    else text = `부재중 ${kind}통화`;
    this.d.postSystemMessage(call.roomId, text);
    this.broadcastState(call.roomId);
  }

  broadcastState(roomId) {
    const call = this.stateOf(roomId);
    for (const m of this.d.store.members(roomId)) {
      if (this.d.isOnline(m.id)) this.d.sendTo(m.id, { type: 'call-state', roomId: Number(roomId), call });
    }
  }

  error(user, code, message) {
    this.d.sendToConn(user.connId, { type: 'error', code, message });
  }
}

function participant(user) {
  return { id: user.id, name: user.name, connId: user.connId, ...(user.guest ? { guest: true } : {}) };
}

function publicUser(p) {
  return { id: p.id, name: p.name, ...(p.guest ? { guest: true } : {}) };
}

function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
