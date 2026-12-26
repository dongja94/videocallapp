// 친구(주소록), 대화방, 메시지 저장소 (accounts.js 와 같은 SQLite DB 사용)
import { randomInt } from 'node:crypto';

export const MAX_ROOM_MEMBERS = 50;
export const MAX_MESSAGE_LENGTH = 2000;
const ROOM_NAME_RE = /^[^\u0000-\u001f]{1,40}$/u;
/** 친구 별명(나에게만 보이는 이름): 제어 문자를 뺀 1~20자 */
const ALIAS_RE = /^[^\u0000-\u001f\u007f]{1,20}$/u;

export class ChatError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export class ChatStore {
  /** @param {import('node:sqlite').DatabaseSync} db */
  constructor(db) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS contacts (
        owner_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        contact_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (owner_id, contact_id)
      );
      CREATE INDEX IF NOT EXISTS contacts_contact ON contacts(contact_id);
      CREATE TABLE IF NOT EXISTS rooms (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        name       TEXT,
        is_group   INTEGER NOT NULL,
        direct_key TEXT UNIQUE,
        created_by TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_members (
        room_id      INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        joined_at    INTEGER NOT NULL,
        last_read_id INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (room_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS room_members_user ON room_members(user_id);
      CREATE TABLE IF NOT EXISTS messages (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id    INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        sender_id  TEXT,
        kind       TEXT NOT NULL,
        body       TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_room ON messages(room_id, id);
    `);
    // 예전 DB 에 없는 열 추가: 친구 별명, 방 초대 링크 코드, 회의방 표시
    const hasColumn = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
    if (!hasColumn('contacts', 'alias')) db.exec('ALTER TABLE contacts ADD COLUMN alias TEXT');
    if (!hasColumn('rooms', 'invite_code')) db.exec('ALTER TABLE rooms ADD COLUMN invite_code TEXT');
    if (!hasColumn('rooms', 'meeting')) db.exec('ALTER TABLE rooms ADD COLUMN meeting INTEGER NOT NULL DEFAULT 0');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS rooms_invite_code ON rooms(invite_code)');
    const p = (sql) => db.prepare(sql);
    this.q = {
      user: p('SELECT id, name, is_guest FROM users WHERE id = ?'),
      contacts: p(`SELECT u.id, u.name, c.alias FROM contacts c JOIN users u ON u.id = c.contact_id
                   WHERE c.owner_id = ? ORDER BY COALESCE(c.alias, u.name) COLLATE NOCASE`),
      contact: p(`SELECT u.id, u.name, c.alias FROM contacts c JOIN users u ON u.id = c.contact_id
                  WHERE c.owner_id = ? AND c.contact_id = ?`),
      aliases: p('SELECT contact_id AS id, alias FROM contacts WHERE owner_id = ? AND alias IS NOT NULL'),
      setAlias: p('UPDATE contacts SET alias = ? WHERE owner_id = ? AND contact_id = ?'),
      addContact: p('INSERT OR IGNORE INTO contacts (owner_id, contact_id, created_at) VALUES (?, ?, ?)'),
      removeContact: p('DELETE FROM contacts WHERE owner_id = ? AND contact_id = ?'),
      followers: p('SELECT owner_id AS id FROM contacts WHERE contact_id = ?'),
      coMembers: p(`SELECT DISTINCT b.user_id AS id FROM room_members a JOIN room_members b ON a.room_id = b.room_id
                    WHERE a.user_id = ? AND b.user_id != ?`),
      directRoom: p('SELECT id FROM rooms WHERE direct_key = ?'),
      insertRoom: p('INSERT INTO rooms (name, is_group, direct_key, created_by, created_at) VALUES (?, ?, ?, ?, ?)'),
      insertMember: p('INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at, last_read_id) VALUES (?, ?, ?, ?)'),
      deleteMember: p('DELETE FROM room_members WHERE room_id = ? AND user_id = ?'),
      deleteRoom: p('DELETE FROM rooms WHERE id = ?'),
      room: p('SELECT id, name, is_group, invite_code, meeting FROM rooms WHERE id = ?'),
      roomByCode: p('SELECT id, name, is_group, invite_code, meeting FROM rooms WHERE invite_code = ?'),
      setInviteCode: p('UPDATE rooms SET invite_code = ? WHERE id = ?'),
      insertMeeting: p('INSERT INTO rooms (name, is_group, direct_key, created_by, created_at, invite_code, meeting) VALUES (?, 1, NULL, ?, ?, ?, 1)'),
      expiredGuests: p(`SELECT m.room_id, m.user_id FROM room_members m JOIN users u ON u.id = m.user_id
                        WHERE u.is_guest = 1 AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ?)`),
      isMember: p('SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?'),
      members: p(`SELECT u.id, u.name, u.is_guest FROM room_members m JOIN users u ON u.id = m.user_id
                  WHERE m.room_id = ? ORDER BY m.joined_at, u.id`),
      roomIdsFor: p(`SELECT m.room_id AS id FROM room_members m
                     LEFT JOIN (SELECT room_id, MAX(id) AS last_id FROM messages GROUP BY room_id) lm ON lm.room_id = m.room_id
                     WHERE m.user_id = ? ORDER BY COALESCE(lm.last_id, 0) DESC, m.room_id DESC`),
      lastMessage: p(`SELECT m.id, m.room_id, m.sender_id, u.name AS sender_name, m.kind, m.body, m.created_at
                      FROM messages m LEFT JOIN users u ON u.id = m.sender_id
                      WHERE m.room_id = ? ORDER BY m.id DESC LIMIT 1`),
      unread: p(`SELECT COUNT(*) AS n FROM messages m JOIN room_members rm ON rm.room_id = m.room_id AND rm.user_id = ?
                 WHERE m.room_id = ? AND m.id > rm.last_read_id AND (m.sender_id IS NULL OR m.sender_id != ?)`),
      insertMessage: p('INSERT INTO messages (room_id, sender_id, kind, body, created_at) VALUES (?, ?, ?, ?, ?)'),
      message: p(`SELECT m.id, m.room_id, m.sender_id, u.name AS sender_name, m.kind, m.body, m.created_at
                  FROM messages m LEFT JOIN users u ON u.id = m.sender_id WHERE m.id = ?`),
      messagesBefore: p(`SELECT m.id, m.room_id, m.sender_id, u.name AS sender_name, m.kind, m.body, m.created_at
                         FROM messages m LEFT JOIN users u ON u.id = m.sender_id
                         WHERE m.room_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`),
      markRead: p('UPDATE room_members SET last_read_id = MAX(last_read_id, ?) WHERE room_id = ? AND user_id = ?'),
      maxMessageId: p('SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE room_id = ?'),
    };
  }

  tx(fn) {
    this.db.exec('BEGIN');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** 회원 {id, name}. 손님은 친구 추가/초대 대상이 아니므로 없는 것으로 본다. */
  getUser(id) {
    if (typeof id !== 'string') return null;
    const u = this.q.user.get(id.trim().toLowerCase());
    return u && !u.is_guest ? { id: u.id, name: u.name } : null;
  }

  // ---------------- 친구 ----------------
  /** @returns {{id, name, alias}[]}  alias: 내가 붙인 별명 (없으면 null) */
  contacts(ownerId) {
    return this.q.contacts.all(ownerId).map(toContact);
  }

  addContact(ownerId, contactId) {
    const user = this.getUser(contactId);
    if (!user) throw new ChatError('user_not_found', '해당 아이디의 사용자가 없습니다', 404);
    if (user.id === ownerId) throw new ChatError('self', '자기 자신은 친구로 추가할 수 없습니다');
    this.q.addContact.run(ownerId, user.id, Date.now());
    return toContact(this.q.contact.get(ownerId, user.id));
  }

  /** 친구 별명 바꾸기. 빈 문자열이나 null 이면 별명을 지운다. */
  setAlias(ownerId, contactId, rawAlias) {
    const id = String(contactId ?? '').trim().toLowerCase();
    if (!this.q.contact.get(ownerId, id)) throw new ChatError('not_contact', '친구 목록에 없는 사용자입니다', 404);
    const alias = typeof rawAlias === 'string' ? rawAlias.trim() : '';
    if (rawAlias != null && typeof rawAlias !== 'string') throw new ChatError('invalid_alias', '잘못된 별명입니다');
    if (alias && !ALIAS_RE.test(alias)) throw new ChatError('invalid_alias', '별명은 1~20자입니다');
    this.q.setAlias.run(alias || null, ownerId, id);
    return toContact(this.q.contact.get(ownerId, id));
  }

  /** ownerId 가 붙인 별명 contactId -> alias */
  aliasesOf(ownerId) {
    return new Map(this.q.aliases.all(ownerId).map((r) => [r.id, r.alias]));
  }

  removeContact(ownerId, contactId) {
    this.q.removeContact.run(ownerId, String(contactId));
  }

  /** userId 의 접속 상태를 알아야 하는 사용자들 (나를 친구로 둔 사람 + 같은 방 멤버) */
  interestedIn(userId) {
    const ids = new Set(this.q.followers.all(userId).map((r) => r.id));
    for (const r of this.q.coMembers.all(userId, userId)) ids.add(r.id);
    return ids;
  }

  // ---------------- 대화방 ----------------
  /**
   * 대화방 만들기. 상대가 1명이고 group 이 아니면 1:1 방(이미 있으면 그 방)을 돌려준다.
   * @returns {{roomId:number, created:boolean}}
   */
  createRoom(creatorId, memberIds, { name, group } = {}) {
    const ids = [...new Set((Array.isArray(memberIds) ? memberIds : []).map((x) => String(x).trim().toLowerCase()))].filter(
      (x) => x && x !== creatorId
    );
    if (ids.length === 0) throw new ChatError('no_members', '대화 상대를 선택하세요');
    if (ids.length + 1 > MAX_ROOM_MEMBERS) throw new ChatError('too_many', `대화방은 최대 ${MAX_ROOM_MEMBERS}명입니다`);
    for (const id of ids) if (!this.getUser(id)) throw new ChatError('user_not_found', `없는 사용자입니다: ${id}`, 404);
    const roomName = typeof name === 'string' && name.trim() ? name.trim() : null;
    if (roomName && !ROOM_NAME_RE.test(roomName)) throw new ChatError('invalid_name', '방 이름은 1~40자입니다');

    const now = Date.now();
    if (ids.length === 1 && !group && !roomName) {
      const key = [creatorId, ids[0]].sort().join('|');
      const existing = this.q.directRoom.get(key);
      if (existing) return { roomId: existing.id, created: false };
      return this.tx(() => {
        const roomId = Number(this.q.insertRoom.run(null, 0, key, creatorId, now).lastInsertRowid);
        this.q.insertMember.run(roomId, creatorId, now, 0);
        this.q.insertMember.run(roomId, ids[0], now, 0);
        return { roomId, created: true };
      });
    }
    return this.tx(() => {
      const roomId = Number(this.q.insertRoom.run(roomName, 1, null, creatorId, now).lastInsertRowid);
      for (const id of [creatorId, ...ids]) this.q.insertMember.run(roomId, id, now, 0);
      return { roomId, created: true };
    });
  }

  /** 단체방에 초대. 새로 들어온 사용자 목록을 돌려준다. */
  invite(roomId, byId, userIds) {
    const room = this.requireMember(roomId, byId);
    if (!room.is_group) throw new ChatError('not_group', '1:1 대화방에는 초대할 수 없습니다. 새 단체방을 만드세요');
    const current = new Set(this.members(roomId).map((m) => m.id));
    const added = [];
    const ids = [...new Set((Array.isArray(userIds) ? userIds : []).map((x) => String(x).trim().toLowerCase()))];
    for (const id of ids) {
      if (current.has(id)) continue;
      const user = this.getUser(id);
      if (!user) throw new ChatError('user_not_found', `없는 사용자입니다: ${id}`, 404);
      added.push(user);
    }
    if (current.size + added.length > MAX_ROOM_MEMBERS) throw new ChatError('too_many', `대화방은 최대 ${MAX_ROOM_MEMBERS}명입니다`);
    const lastId = this.q.maxMessageId.get(roomId).id;
    const now = Date.now();
    this.tx(() => {
      // 초대받은 사람에게 이전 대화는 안 읽은 것으로 세지 않는다
      for (const u of added) this.q.insertMember.run(roomId, u.id, now, lastId);
    });
    return added;
  }

  /** 단체방 나가기. 남은 멤버가 없으면 방을 지운다. */
  leave(roomId, userId) {
    const room = this.requireMember(roomId, userId);
    if (!room.is_group) throw new ChatError('not_group', '1:1 대화방은 나갈 수 없습니다');
    this.q.deleteMember.run(roomId, userId);
    if (this.members(roomId).length === 0) {
      this.q.deleteRoom.run(roomId);
      return { deleted: true };
    }
    return { deleted: false };
  }

  requireMember(roomId, userId) {
    const room = this.q.room.get(Number(roomId));
    if (!room || !this.q.isMember.get(room.id, userId)) throw new ChatError('not_found', '대화방을 찾을 수 없습니다', 404);
    return room;
  }

  isMember(roomId, userId) {
    return !!this.q.isMember.get(Number(roomId), userId);
  }

  /** 방 멤버 [{id, name, guest?}] (손님만 guest: true) */
  members(roomId) {
    return this.q.members.all(Number(roomId)).map((r) => (r.is_guest ? { id: r.id, name: r.name, guest: true } : { id: r.id, name: r.name }));
  }

  /** viewer 기준 대화방 정보 */
  roomFor(roomId, viewerId) {
    const room = this.q.room.get(Number(roomId));
    if (!room) return null;
    const members = this.members(room.id);
    const others = members.filter((m) => m.id !== viewerId);
    let name = room.name;
    if (!name) {
      // 이름 없는 방은 상대 이름으로 부른다. 내가 별명을 붙인 친구는 별명으로.
      const aliases = this.aliasesOf(viewerId);
      const nameOf = (m) => aliases.get(m.id) ?? m.name;
      name = room.is_group
        ? others.map(nameOf).slice(0, 4).join(', ') + (others.length > 4 ? ` 외 ${others.length - 4}명` : '')
        : (others[0] && nameOf(others[0])) ?? '(알 수 없음)';
    }
    const last = this.q.lastMessage.get(room.id);
    return {
      id: room.id,
      name: name || '(빈 대화방)',
      isGroup: !!room.is_group,
      /** 회의방: 링크로 누구나(손님 포함) 들어올 수 있고, 통화를 시작해도 벨이 울리지 않는다 */
      meeting: !!room.meeting,
      /** 초대 링크 코드 (링크: <서버>/m/<코드>). 없으면 null */
      inviteCode: room.invite_code ?? null,
      members,
      lastMessage: last ? toMessage(last) : null,
      unread: this.q.unread.get(viewerId, room.id, viewerId).n,
    };
  }

  // ---------------- 회의방 / 초대 링크 ----------------
  /** 회의방 만들기: 만든 사람만 있는 단체방 + 초대 링크 코드 */
  createMeeting(creatorId, rawName) {
    const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : null;
    if (name && !ROOM_NAME_RE.test(name)) throw new ChatError('invalid_name', '회의 이름은 1~40자입니다');
    const now = Date.now();
    return this.tx(() => {
      const roomId = Number(this.q.insertMeeting.run(name, creatorId, now, this.newCode()).lastInsertRowid);
      this.q.insertMember.run(roomId, creatorId, now, 0);
      return roomId;
    });
  }

  /** 단체방의 초대 링크를 만들거나 새 코드로 바꾼다 (이전 링크는 더 이상 쓸 수 없다) */
  resetInviteCode(roomId, byId) {
    const room = this.requireMember(roomId, byId);
    if (!room.is_group) throw new ChatError('not_group', '1:1 대화방에는 초대 링크를 만들 수 없습니다');
    this.q.setInviteCode.run(this.newCode(), room.id);
  }

  /** 초대 링크 끄기 */
  clearInviteCode(roomId, byId) {
    const room = this.requireMember(roomId, byId);
    this.q.setInviteCode.run(null, room.id);
  }

  /** 링크 코드로 방 찾기 (없으면 null) */
  roomByCode(code) {
    const c = normalizeCode(code);
    return c ? this.q.roomByCode.get(c) ?? null : null;
  }

  /**
   * 초대 링크로 들어가기. 손님은 회의방에만 들어갈 수 있다.
   * @returns {{roomId:number, added:boolean}}
   */
  joinByCode(code, user) {
    const room = this.roomByCode(code);
    if (!room) throw new ChatError('link_not_found', '없거나 만료된 링크입니다', 404);
    if (user.guest && !room.meeting) throw new ChatError('login_required', '로그인해야 들어갈 수 있는 방입니다', 403);
    if (this.isMember(room.id, user.id)) return { roomId: room.id, added: false };
    if (this.members(room.id).length >= MAX_ROOM_MEMBERS) throw new ChatError('too_many', `대화방은 최대 ${MAX_ROOM_MEMBERS}명입니다`);
    // 회의방은 이전 대화를 볼 수 있지만 안 읽은 것으로 세지는 않는다
    this.q.insertMember.run(room.id, user.id, Date.now(), this.q.maxMessageId.get(room.id).id);
    return { roomId: room.id, added: true };
  }

  /** 세션이 만료된 손님을 방에서 내보낸다. 멤버가 없어진 방은 지운다. @returns {{roomId, userId}[]} */
  removeExpiredGuests() {
    const rows = this.q.expiredGuests.all(Date.now());
    if (!rows.length) return [];
    this.tx(() => {
      for (const r of rows) {
        this.q.deleteMember.run(r.room_id, r.user_id);
        if (this.members(r.room_id).length === 0) this.q.deleteRoom.run(r.room_id);
      }
    });
    return rows.map((r) => ({ roomId: r.room_id, userId: r.user_id }));
  }

  /** 링크 코드: 소문자 10자를 3-4-3 으로 나눈 것 (예: abc-defg-hij) */
  newCode() {
    const letters = 'abcdefghijkmnopqrstuvwxyz'; // l 은 1 과 헷갈려서 뺀다
    for (;;) {
      let raw = '';
      for (let i = 0; i < 10; i++) raw += letters[randomInt(letters.length)];
      const code = `${raw.slice(0, 3)}-${raw.slice(3, 7)}-${raw.slice(7)}`;
      if (!this.q.roomByCode.get(code)) return code;
    }
  }

  roomsFor(userId) {
    return this.q.roomIdsFor.all(userId).map((r) => this.roomFor(r.id, userId)).filter(Boolean);
  }

  // ---------------- 메시지 ----------------
  addMessage(roomId, senderId, kind, body) {
    const text = String(body ?? '').trim();
    if (!text) throw new ChatError('empty', '빈 메시지입니다');
    if (text.length > MAX_MESSAGE_LENGTH) throw new ChatError('too_long', `메시지는 ${MAX_MESSAGE_LENGTH}자까지입니다`);
    const id = Number(this.q.insertMessage.run(Number(roomId), senderId, kind, text, Date.now()).lastInsertRowid);
    if (senderId) this.q.markRead.run(id, Number(roomId), senderId);
    return toMessage(this.q.message.get(id));
  }

  messages(roomId, before, limit) {
    const b = Number(before) > 0 ? Number(before) : Number.MAX_SAFE_INTEGER;
    const n = Math.min(Math.max(Number(limit) || 50, 1), 100);
    return this.q.messagesBefore.all(Number(roomId), b, n).map(toMessage).reverse();
  }

  markRead(roomId, userId, messageId) {
    this.q.markRead.run(Number(messageId) || 0, Number(roomId), userId);
  }
}

function normalizeCode(code) {
  const c = typeof code === 'string' ? code.trim().toLowerCase() : '';
  return /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(c) ? c : null;
}

function toMessage(r) {
  return {
    id: r.id,
    roomId: r.room_id,
    senderId: r.sender_id,
    senderName: r.sender_name ?? null,
    kind: r.kind,
    body: r.body,
    createdAt: r.created_at,
  };
}

function toContact(r) {
  return { id: r.id, name: r.name, alias: r.alias ?? null };
}
