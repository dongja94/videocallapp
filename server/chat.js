// 친구(주소록), 대화방, 메시지 저장소 (accounts.js 와 같은 SQLite DB 사용)

export const MAX_ROOM_MEMBERS = 50;
export const MAX_MESSAGE_LENGTH = 2000;
const ROOM_NAME_RE = /^[^\u0000-\u001f]{1,40}$/u;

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
    const p = (sql) => db.prepare(sql);
    this.q = {
      user: p('SELECT id, name FROM users WHERE id = ?'),
      contacts: p(`SELECT u.id, u.name FROM contacts c JOIN users u ON u.id = c.contact_id
                   WHERE c.owner_id = ? ORDER BY u.name COLLATE NOCASE`),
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
      room: p('SELECT id, name, is_group FROM rooms WHERE id = ?'),
      isMember: p('SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?'),
      members: p(`SELECT u.id, u.name FROM room_members m JOIN users u ON u.id = m.user_id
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

  getUser(id) {
    return typeof id === 'string' ? this.q.user.get(id.trim().toLowerCase()) ?? null : null;
  }

  // ---------------- 친구 ----------------
  contacts(ownerId) {
    return this.q.contacts.all(ownerId).map((r) => ({ id: r.id, name: r.name }));
  }

  addContact(ownerId, contactId) {
    const user = this.getUser(contactId);
    if (!user) throw new ChatError('user_not_found', '해당 아이디의 사용자가 없습니다', 404);
    if (user.id === ownerId) throw new ChatError('self', '자기 자신은 친구로 추가할 수 없습니다');
    this.q.addContact.run(ownerId, user.id, Date.now());
    return { id: user.id, name: user.name };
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

  members(roomId) {
    return this.q.members.all(Number(roomId)).map((r) => ({ id: r.id, name: r.name }));
  }

  /** viewer 기준 대화방 정보 */
  roomFor(roomId, viewerId) {
    const room = this.q.room.get(Number(roomId));
    if (!room) return null;
    const members = this.members(room.id);
    const others = members.filter((m) => m.id !== viewerId);
    let name = room.name;
    if (!name) {
      name = room.is_group
        ? others.map((m) => m.name).slice(0, 4).join(', ') + (others.length > 4 ? ` 외 ${others.length - 4}명` : '')
        : others[0]?.name ?? '(알 수 없음)';
    }
    const last = this.q.lastMessage.get(room.id);
    return {
      id: room.id,
      name: name || '(빈 대화방)',
      isGroup: !!room.is_group,
      members,
      lastMessage: last ? toMessage(last) : null,
      unread: this.q.unread.get(viewerId, room.id, viewerId).n,
    };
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
