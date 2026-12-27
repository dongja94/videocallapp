package com.example.videocall.chat

import android.util.Log
import com.example.videocall.model.Contact
import com.example.videocall.model.Message
import com.example.videocall.model.Room
import com.example.videocall.model.UserResult
import com.example.videocall.model.mapObjects
import com.example.videocall.model.toActiveCall
import com.example.videocall.model.toContact
import com.example.videocall.model.toMessage
import com.example.videocall.model.toRoom
import com.example.videocall.net.ApiClient
import com.example.videocall.signaling.ConnectionState
import com.example.videocall.signaling.SignalingClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/** 친구, 대화방, 메시지 상태. REST 로 불러오고 WebSocket 이벤트로 실시간 갱신한다. */
class ChatRepository(private val api: ApiClient, private val signaling: SignalingClient) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private val _contacts = MutableStateFlow<List<Contact>>(emptyList())
    val contacts: StateFlow<List<Contact>> = _contacts.asStateFlow()

    private val _rooms = MutableStateFlow<List<Room>>(emptyList())
    val rooms: StateFlow<List<Room>> = _rooms.asStateFlow()

    /** 대화방별로 불러온 메시지 (오래된 것 -> 최신 순) */
    private val _messages = MutableStateFlow<Map<Long, List<Message>>>(emptyMap())
    val messages: StateFlow<Map<Long, List<Message>>> = _messages.asStateFlow()

    /** 더 불러올 이전 메시지가 있는지 */
    private val hasMore = mutableMapOf<Long, Boolean>()

    private val _errors = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val errors: SharedFlow<String> = _errors.asSharedFlow()

    /** 지금 화면에 열려 있는 대화방 (새 메시지를 바로 읽음 처리) */
    @Volatile var openRoomId: Long? = null

    init {
        scope.launch { signaling.messages.collect { handle(it) } }
        scope.launch {
            signaling.state.collect {
                when (it) {
                    is ConnectionState.Connected -> refresh()
                    ConnectionState.Disconnected, ConnectionState.AuthFailed, ConnectionState.Replaced -> clear()
                    else -> Unit
                }
            }
        }
    }

    private val myId: String? get() = signaling.me?.id

    fun room(roomId: Long): Room? = _rooms.value.firstOrNull { it.id == roomId }

    fun canLoadMore(roomId: Long) = hasMore[roomId] ?: true

    // ------------------------------------------------------------------
    // 불러오기
    // ------------------------------------------------------------------

    suspend fun refresh() {
        try {
            _contacts.value = api.get("/api/contacts").optJSONArray("contacts").mapObjects { it.toContact() }
            _rooms.value = sortRooms(api.get("/api/rooms").optJSONArray("rooms").mapObjects { it.toRoom() })
            openRoomId?.let { loadMessages(it) }
        } catch (e: Exception) {
            Log.w(TAG, "refresh failed", e)
        }
    }

    suspend fun loadMessages(roomId: Long) {
        try {
            val list = api.get("/api/rooms/$roomId/messages?limit=$PAGE").optJSONArray("messages").mapObjects { it.toMessage() }
            hasMore[roomId] = list.size >= PAGE
            _messages.update { all ->
                // 아직 서버 확인을 못 받은 내 메시지는 유지
                val pending = all[roomId].orEmpty().filter { it.pending }
                all + (roomId to (list + pending))
            }
            markRead(roomId)
        } catch (e: Exception) {
            _errors.tryEmit(e.message ?: "메시지를 불러오지 못했습니다")
        }
    }

    suspend fun loadOlder(roomId: Long) {
        val current = _messages.value[roomId].orEmpty()
        val oldest = current.firstOrNull { !it.pending } ?: return
        if (!canLoadMore(roomId)) return
        try {
            val older = api.get("/api/rooms/$roomId/messages?limit=$PAGE&before=${oldest.id}")
                .optJSONArray("messages").mapObjects { it.toMessage() }
            hasMore[roomId] = older.size >= PAGE
            _messages.update { all -> all + (roomId to (older + all[roomId].orEmpty())) }
        } catch (e: Exception) {
            _errors.tryEmit(e.message ?: "메시지를 불러오지 못했습니다")
        }
    }

    // ------------------------------------------------------------------
    // 친구 / 대화방 (실패 시 ApiException 을 던진다)
    // ------------------------------------------------------------------

    suspend fun addContact(userId: String): Contact {
        val c = api.post("/api/contacts", JSONObject().put("userId", userId.trim())).getJSONObject("contact").toContact()
        _contacts.update { list -> sortContacts(list.filter { it.id != c.id } + c) }
        return c
    }

    suspend fun removeContact(userId: String) {
        api.delete("/api/contacts/$userId")
        _contacts.update { list -> list.filter { it.id != userId } }
    }

    /** 여러 친구 삭제. 일부가 실패하면 성공한 것만 목록에서 지우고 예외를 던진다. */
    suspend fun removeContacts(userIds: Collection<String>) {
        var error: Exception? = null
        for (id in userIds) {
            try {
                removeContact(id)
            } catch (e: Exception) {
                error = e
            }
        }
        error?.let { throw it }
    }

    /** 친구 별명 바꾸기 (빈 문자열이면 지움). 1:1 방 이름은 서버가 room 이벤트로 다시 보낸다. */
    suspend fun setAlias(userId: String, alias: String): Contact {
        val c = api.post("/api/contacts/$userId", JSONObject().put("alias", alias.trim()))
            .getJSONObject("contact").toContact()
        _contacts.update { list -> sortContacts(list.map { if (it.id == c.id) c else it }) }
        return c
    }

    /** 친구 추가용 사용자 검색 (아이디 앞부분 또는 이름 일부, 2자 이상) */
    suspend fun searchUsers(query: String): List<UserResult> {
        val q = query.trim()
        if (q.length < 2) return emptyList()
        val arr = api.get("/api/users/search?q=" + java.net.URLEncoder.encode(q, "UTF-8")).getJSONArray("users")
        return (0 until arr.length()).map { i ->
            val u = arr.getJSONObject(i)
            UserResult(u.getString("id"), u.getString("name"), u.optBoolean("contact"))
        }
    }

    /** 1:1 대화방 열기 (없으면 만든다) */
    suspend fun openDirect(userId: String): Room =
        upsertRoom(api.post("/api/rooms", JSONObject().put("members", JSONArray(listOf(userId)))).getJSONObject("room").toRoom())

    suspend fun createGroup(userIds: List<String>, name: String): Room {
        val body = JSONObject().put("members", JSONArray(userIds)).put("group", true)
        if (name.isNotBlank()) body.put("name", name.trim())
        return upsertRoom(api.post("/api/rooms", body).getJSONObject("room").toRoom())
    }

    suspend fun invite(roomId: Long, userIds: List<String>) {
        upsertRoom(api.post("/api/rooms/$roomId/invite", JSONObject().put("userIds", JSONArray(userIds))).getJSONObject("room").toRoom())
    }

    /** 회의/초대 링크 코드로 방에 들어가기 */
    suspend fun joinByCode(code: String): Room =
        upsertRoom(api.post("/api/meetings/$code/join").getJSONObject("room").toRoom())

    /** 회의방 만들기 (초대 링크 포함). 이름을 비우면 서버가 "OOO님의 회의"로 정한다 */
    suspend fun createMeeting(name: String): Room {
        val body = JSONObject()
        if (name.isNotBlank()) body.put("name", name.trim())
        return upsertRoom(api.post("/api/meetings", body).getJSONObject("room").toRoom())
    }

    /** 단체방 초대 링크 만들기 (이미 있으면 새 코드로 바뀐다) */
    suspend fun createLink(roomId: Long): Room =
        upsertRoom(api.post("/api/rooms/$roomId/link").getJSONObject("room").toRoom())

    suspend fun leave(roomId: Long) {
        api.post("/api/rooms/$roomId/leave")
        removeRoom(roomId)
    }

    // ------------------------------------------------------------------
    // 메시지
    // ------------------------------------------------------------------

    fun send(roomId: Long, text: String) {
        val body = text.trim()
        val me = signaling.me ?: return
        if (body.isEmpty()) return
        val clientId = UUID.randomUUID().toString()
        val pending = Message(
            id = Long.MAX_VALUE, roomId = roomId, senderId = me.id, senderName = me.name, kind = "text",
            body = body, createdAt = System.currentTimeMillis(), pending = true, clientId = clientId,
        )
        _messages.update { all -> all + (roomId to (all[roomId].orEmpty() + pending)) }
        val sent = signaling.send(
            JSONObject().put("type", "msg").put("roomId", roomId).put("body", body).put("clientId", clientId)
        )
        if (!sent) {
            _messages.update { all -> all + (roomId to all[roomId].orEmpty().filter { it.clientId != clientId }) }
            _errors.tryEmit("서버에 연결되어 있지 않아 메시지를 보내지 못했습니다")
        }
    }

    fun markRead(roomId: Long) {
        val last = _messages.value[roomId].orEmpty().lastOrNull { !it.pending } ?: return
        _rooms.update { list -> list.map { if (it.id == roomId) it.copy(unread = 0) else it } }
        scope.launch {
            runCatching { api.post("/api/rooms/$roomId/read", JSONObject().put("messageId", last.id)) }
        }
    }

    // ------------------------------------------------------------------
    // WebSocket 이벤트
    // ------------------------------------------------------------------

    private fun handle(msg: JSONObject) {
        when (msg.optString("type")) {
            "presence" -> {
                val id = msg.getString("id")
                val online = msg.optBoolean("online")
                _contacts.update { list -> list.map { if (it.id == id) it.copy(online = online) else it } }
            }
            "profile" -> msg.optJSONObject("user")?.let { onProfile(it.getString("id"), it.getString("name")) }
            "room" -> upsertRoom(msg.getJSONObject("room").toRoom())
            "room-removed" -> removeRoom(msg.getLong("roomId"))
            "message" -> onMessage(msg.getJSONObject("message").toMessage(), msg.optString("clientId").ifEmpty { null })
            "call-state" -> {
                val roomId = msg.getLong("roomId")
                val call = msg.optJSONObject("call")?.toActiveCall()
                _rooms.update { list -> list.map { if (it.id == roomId) it.copy(activeCall = call) else it } }
            }
        }
    }

    /** 친구/대화 상대(또는 나)의 이름이 바뀜. 방 이름은 서버가 room 이벤트로 따로 보낸다. */
    private fun onProfile(id: String, name: String) {
        _contacts.update { list ->
            if (list.none { it.id == id }) list
            else sortContacts(list.map { if (it.id == id) it.copy(name = name) else it })
        }
        _rooms.update { list ->
            list.map { r ->
                if (r.members.none { it.id == id } && r.lastMessage?.senderId != id) r
                else r.copy(
                    members = r.members.map { if (it.id == id) it.copy(name = name) else it },
                    lastMessage = r.lastMessage?.let { if (it.senderId == id) it.copy(senderName = name) else it },
                )
            }
        }
        _messages.update { all ->
            all.mapValues { (_, list) -> list.map { if (it.senderId == id) it.copy(senderName = name) else it } }
        }
    }

    private fun onMessage(m: Message, clientId: String?) {
        _messages.update { all ->
            val list = all[m.roomId] ?: return@update all // 아직 열어 보지 않은 방은 목록만 갱신
            if (list.any { it.id == m.id }) return@update all
            val withoutPending = if (clientId != null) list.filter { it.clientId != clientId } else list
            all + (m.roomId to (withoutPending + m))
        }
        val known = room(m.roomId)
        if (known == null) {
            scope.launch { refresh() }
            return
        }
        val isOpen = openRoomId == m.roomId
        val fromOther = m.senderId != null && m.senderId != myId
        _rooms.update { list ->
            sortRooms(list.map {
                if (it.id != m.roomId) it
                else it.copy(lastMessage = m, unread = if (!isOpen && (fromOther || m.senderId == null)) it.unread + 1 else it.unread)
            })
        }
        if (isOpen) markRead(m.roomId)
    }

    private fun upsertRoom(room: Room): Room {
        _rooms.update { list -> sortRooms(list.filter { it.id != room.id } + room) }
        return room
    }

    private fun removeRoom(roomId: Long) {
        _rooms.update { list -> list.filter { it.id != roomId } }
        _messages.update { it - roomId }
    }

    private fun clear() {
        _contacts.value = emptyList()
        _rooms.value = emptyList()
        _messages.value = emptyMap()
        hasMore.clear()
    }

    private fun sortContacts(list: List<Contact>) = list.sortedBy { it.displayName.lowercase() }

    private fun sortRooms(list: List<Room>) =
        list.sortedWith(compareByDescending<Room> { it.lastMessage?.id ?: 0L }.thenByDescending { it.id })

    companion object {
        private const val TAG = "ChatRepository"
        private const val PAGE = 50
    }
}
