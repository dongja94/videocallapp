package com.example.videocall.model

import org.json.JSONArray
import org.json.JSONObject

data class User(val id: String, val name: String)

/** [alias]: 내가 붙인 별명 (나에게만 보임). 목록에는 [displayName] 을 보여 준다. */
data class Contact(val id: String, val name: String, val online: Boolean, val alias: String? = null) {
    val displayName: String get() = alias ?: name
}

data class ActiveCall(val callType: String, val participants: List<String>) {
    val video: Boolean get() = callType == "video"
}

data class Room(
    val id: Long,
    val name: String,
    val isGroup: Boolean,
    val members: List<User>,
    val lastMessage: Message?,
    val unread: Int,
    val activeCall: ActiveCall?,
    /** 회의방: 링크로 누구나(손님 포함) 들어올 수 있고 통화를 시작해도 벨이 울리지 않는다 */
    val meeting: Boolean = false,
    /** 초대 링크 코드 (<서버>/m/<코드>). 없으면 null */
    val inviteCode: String? = null,
)

data class Message(
    val id: Long,
    val roomId: Long,
    val senderId: String?,
    val senderName: String?,
    /** text | system */
    val kind: String,
    val body: String,
    val createdAt: Long,
    /** 전송 중(서버 확인 전)인 내 메시지 */
    val pending: Boolean = false,
    val clientId: String? = null,
)

// ---------------- JSON 변환 ----------------

fun JSONObject.toUser() = User(getString("id"), optString("name", getString("id")))

fun JSONObject.toContact() = Contact(
    id = getString("id"),
    name = optString("name", getString("id")),
    online = optBoolean("online"),
    alias = if (isNull("alias")) null else optString("alias").ifEmpty { null },
)

fun JSONObject.toMessage() = Message(
    id = getLong("id"),
    roomId = getLong("roomId"),
    senderId = if (isNull("senderId")) null else getString("senderId"),
    senderName = if (isNull("senderName")) null else getString("senderName"),
    kind = optString("kind", "text"),
    body = optString("body"),
    createdAt = optLong("createdAt"),
)

fun JSONObject.toActiveCall(): ActiveCall {
    val arr = optJSONArray("participants") ?: JSONArray()
    return ActiveCall(optString("callType", "video"), (0 until arr.length()).map { arr.getString(it) })
}

fun JSONObject.toRoom(): Room {
    val members = optJSONArray("members") ?: JSONArray()
    return Room(
        id = getLong("id"),
        name = optString("name"),
        isGroup = optBoolean("isGroup"),
        members = (0 until members.length()).map { members.getJSONObject(it).toUser() },
        lastMessage = optJSONObject("lastMessage")?.toMessage(),
        unread = optInt("unread"),
        activeCall = optJSONObject("activeCall")?.toActiveCall(),
        meeting = optBoolean("meeting"),
        inviteCode = if (isNull("inviteCode")) null else optString("inviteCode").ifEmpty { null },
    )
}

fun <T> JSONArray?.mapObjects(transform: (JSONObject) -> T): List<T> =
    if (this == null) emptyList() else (0 until length()).map { transform(getJSONObject(it)) }

/** 사용자 검색 결과. contact: 이미 내 친구인지 */
data class UserResult(val id: String, val name: String, val contact: Boolean)
