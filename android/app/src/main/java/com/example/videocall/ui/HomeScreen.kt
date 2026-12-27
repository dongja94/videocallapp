package com.example.videocall.ui

import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Chat
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.GroupAdd
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.PersonAdd
import androidx.compose.material.icons.filled.PersonRemove
import androidx.compose.material.icons.filled.QrCode
import androidx.compose.material.icons.filled.QrCodeScanner
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.VideoCall
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.example.videocall.auth.Session
import com.example.videocall.chat.ChatRepository
import com.example.videocall.model.Contact
import com.example.videocall.model.Room
import com.example.videocall.model.UserResult
import com.example.videocall.signaling.ConnectionState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HomeScreen(
    session: Session,
    connection: ConnectionState,
    chat: ChatRepository,
    onOpenRoom: (Long) -> Unit,
    onNewGroup: () -> Unit,
    onCallContact: (userId: String, video: Boolean) -> Unit,
    onReconnect: () -> Unit,
    onProfile: () -> Unit,
    onMyQr: () -> Unit,
    onScanQr: () -> Unit,
    /** 회의방에서 영상 회의 시작 */
    onStartMeeting: (Room) -> Unit,
    /** 선택한 탭 (0 친구, 1 대화, 2 회의). 대화방에 들어갔다 돌아와도 유지되도록 바깥에서 받는다 */
    tabState: MutableState<Int>,
    /** 알림 설정 안내 (앱이 꺼져 있을 때 전화를 못 받는 경우) */
    notice: String? = null,
    onNotice: (() -> Unit)? = null,
) {
    var tab by tabState
    var showAdd by remember { mutableStateOf(false) }
    val contacts by chat.contacts.collectAsStateWithLifecycle()
    val allRooms by chat.rooms.collectAsStateWithLifecycle()
    // 회의방은 회의 탭에, 나머지는 대화 탭에 보여 준다
    val rooms = remember(allRooms) { allRooms.filterNot { it.meeting } }
    val meetings = remember(allRooms) { allRooms.filter { it.meeting } }
    val chatUnread = rooms.sumOf { it.unread }
    val meetingUnread = meetings.sumOf { it.unread }
    var showNewMeeting by remember { mutableStateOf(false) }
    var showJoinMeeting by remember { mutableStateOf(false) }
    var createdMeeting by remember { mutableStateOf<Room?>(null) }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current

    // 친구 편집 모드: 여러 명을 골라 삭제
    var editing by rememberSaveable { mutableStateOf(false) }
    val selected = remember { mutableStateListOf<String>() }
    var editingContact by remember { mutableStateOf<Contact?>(null) }
    var confirmBulkDelete by remember { mutableStateOf(false) }
    fun stopEditing() {
        editing = false
        selected.clear()
    }
    // 목록에서 사라진 친구는 선택에서도 뺀다
    LaunchedEffect(contacts) {
        val ids = contacts.map { it.id }.toSet()
        selected.retainAll(ids)
        if (contacts.isEmpty()) editing = false
    }
    BackHandler(enabled = editing) { stopEditing() }

    Scaffold(
        topBar = {
            if (editing) {
                TopAppBar(
                    navigationIcon = { IconButton(onClick = { stopEditing() }) { Icon(Icons.Default.Close, "편집 끝내기") } },
                    title = { Text(if (selected.isEmpty()) "친구 편집" else "${selected.size}명 선택") },
                    actions = {
                        val all = selected.size == contacts.size
                        TextButton(onClick = {
                            selected.clear()
                            if (!all) selected.addAll(contacts.map { it.id })
                        }) { Text(if (all) "선택 해제" else "전체 선택") }
                        IconButton(enabled = selected.isNotEmpty(), onClick = { confirmBulkDelete = true }) {
                            Icon(Icons.Default.Delete, "선택한 친구 삭제")
                        }
                    },
                )
            } else {
                TopAppBar(
                    title = {
                        Column(Modifier.clickable(onClick = onProfile)) {
                            Text(when (tab) { 0 -> "친구"; 1 -> "대화"; else -> "회의" })
                            Text("${session.name} @${session.userId}", fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    },
                    actions = {
                        if (tab == 0) {
                            IconButton(onClick = onMyQr) { Icon(Icons.Default.QrCode, "내 QR 코드") }
                            if (contacts.isNotEmpty()) {
                                IconButton(onClick = { editing = true }) { Icon(Icons.Default.Edit, "친구 편집") }
                            }
                        }
                        IconButton(onClick = onProfile) { Avatar(session.name, 32.dp) }
                    },
                )
            }
        },
        bottomBar = {
            NavigationBar {
                NavigationBarItem(
                    selected = tab == 0, onClick = { tab = 0 },
                    icon = { Icon(Icons.Default.Person, null) }, label = { Text("친구") },
                )
                NavigationBarItem(
                    selected = tab == 1, onClick = { stopEditing(); tab = 1 },
                    icon = {
                        Box {
                            Icon(Icons.AutoMirrored.Filled.Chat, null)
                            if (chatUnread > 0) Box(Modifier.align(Alignment.TopEnd).padding(start = 14.dp)) { UnreadBadge(chatUnread) }
                        }
                    },
                    label = { Text("대화") },
                )
                NavigationBarItem(
                    selected = tab == 2, onClick = { stopEditing(); tab = 2 },
                    icon = {
                        Box {
                            Icon(Icons.Default.VideoCall, null)
                            if (meetingUnread > 0) Box(Modifier.align(Alignment.TopEnd).padding(start = 14.dp)) { UnreadBadge(meetingUnread) }
                        }
                    },
                    label = { Text("회의") },
                )
            }
        },
        floatingActionButton = {
            // 회의 탭은 목록 위의 "새 회의" 버튼을 쓴다
            if (!editing && tab != 2) {
                FloatingActionButton(onClick = { if (tab == 0) showAdd = true else onNewGroup() }) {
                    Icon(if (tab == 0) Icons.Default.PersonAdd else Icons.Default.GroupAdd, if (tab == 0) "친구 추가" else "단체방 만들기")
                }
            }
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            when (connection) {
                is ConnectionState.Connected -> Unit
                is ConnectionState.Reconnecting -> StatusBanner("${connection.reason} · 다시 연결하는 중...", onReconnect)
                ConnectionState.Connecting -> StatusBanner("서버에 연결하는 중...", null)
                else -> StatusBanner("서버에 연결되어 있지 않습니다", onReconnect)
            }
            if (notice != null) StatusBanner(notice, onNotice, actionLabel = "설정")
            if (tab == 0) {
                ContactsTab(
                    contacts = contacts,
                    editing = editing,
                    selected = selected,
                    onToggle = { id -> if (id in selected) selected.remove(id) else selected.add(id) },
                    onEdit = { editingContact = it },
                    onChat = { id ->
                        scope.launch {
                            runCatching { chat.openDirect(id) }
                                .onSuccess { onOpenRoom(it.id) }
                                .onFailure { Toast.makeText(context, it.message, Toast.LENGTH_SHORT).show() }
                        }
                    },
                    onCall = onCallContact,
                )
            } else if (tab == 1) {
                RoomsTab(rooms = rooms, onOpen = onOpenRoom)
            } else {
                MeetingsTab(
                    meetings = meetings,
                    onNewMeeting = { showNewMeeting = true },
                    onJoinByLink = { showJoinMeeting = true },
                    onOpen = onOpenRoom,
                )
            }
        }
    }

    if (showAdd) {
        AddContactDialog(
            onDismiss = { showAdd = false },
            onSearch = { chat.searchUsers(it) },
            onAddUser = { id ->
                val c = chat.addContact(id)
                Toast.makeText(context, "${c.displayName}님을 친구로 추가했습니다", Toast.LENGTH_SHORT).show()
            },
            onAdd = { id ->
                chat.addContact(id)
                showAdd = false
                Toast.makeText(context, "친구를 추가했습니다", Toast.LENGTH_SHORT).show()
            },
            onScanQr = { showAdd = false; onScanQr() },
        )
    }

    if (showNewMeeting) {
        NewMeetingDialog(
            myName = session.name,
            onDismiss = { showNewMeeting = false },
            onCreate = { name ->
                createdMeeting = chat.createMeeting(name)
                showNewMeeting = false
            },
        )
    }

    createdMeeting?.let { room ->
        MeetingCreatedDialog(
            room = room,
            onStart = { createdMeeting = null; onStartMeeting(chat.room(room.id) ?: room) },
            onOpen = { createdMeeting = null; onOpenRoom(room.id) },
        )
    }

    if (showJoinMeeting) {
        JoinMeetingDialog(
            onDismiss = { showJoinMeeting = false },
            onJoin = { code ->
                val room = chat.joinByCode(code)
                showJoinMeeting = false
                onOpenRoom(room.id)
            },
        )
    }

    editingContact?.let { c ->
        ContactEditDialog(
            contact = c,
            onDismiss = { editingContact = null },
            onSave = { alias ->
                chat.setAlias(c.id, alias)
                editingContact = null
            },
            onDelete = {
                chat.removeContact(c.id)
                editingContact = null
                Toast.makeText(context, "친구를 삭제했습니다", Toast.LENGTH_SHORT).show()
            },
        )
    }

    if (confirmBulkDelete) {
        val names = contacts.filter { it.id in selected }.map { it.displayName }
        AlertDialog(
            onDismissRequest = { confirmBulkDelete = false },
            title = { Text("친구 ${names.size}명 삭제") },
            text = {
                Text(
                    names.take(5).joinToString(", ") + (if (names.size > 5) " 외 ${names.size - 5}명" else "") +
                        "\n\n친구 목록에서 삭제할까요? 대화방과 메시지는 그대로 남습니다."
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    confirmBulkDelete = false
                    val ids = selected.toList()
                    scope.launch {
                        runCatching { chat.removeContacts(ids) }
                            .onSuccess { Toast.makeText(context, "친구 ${ids.size}명을 삭제했습니다", Toast.LENGTH_SHORT).show() }
                            .onFailure { Toast.makeText(context, it.message, Toast.LENGTH_SHORT).show() }
                        stopEditing()
                    }
                }) { Text("삭제", color = Red) }
            },
            dismissButton = { TextButton(onClick = { confirmBulkDelete = false }) { Text("취소") } },
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ContactsTab(
    contacts: List<Contact>,
    editing: Boolean,
    selected: List<String>,
    onToggle: (String) -> Unit,
    onEdit: (Contact) -> Unit,
    onChat: (String) -> Unit,
    onCall: (String, Boolean) -> Unit,
) {
    if (contacts.isEmpty()) {
        EmptyText("+ 버튼으로 친구의 아이디를 추가하거나\n오른쪽 위 QR 버튼으로 QR 코드를 주고받으세요")
        return
    }
    val online = contacts.count { it.online }
    LazyColumn(Modifier.fillMaxSize()) {
        item {
            Text(
                if (editing) "삭제할 친구를 고르거나 ✎ 를 눌러 별명을 바꾸세요" else "친구 ${contacts.size}명 · 접속 중 $online",
                Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                fontSize = 13.sp,
            )
        }
        items(contacts, key = { it.id }) { c ->
            val checked = c.id in selected
            ListItem(
                modifier = if (editing) {
                    Modifier.clickable { onToggle(c.id) }
                } else {
                    Modifier.combinedClickable(onClick = { onChat(c.id) }, onLongClick = { onEdit(c) })
                },
                leadingContent = {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        if (editing) Checkbox(checked = checked, onCheckedChange = { onToggle(c.id) })
                        Avatar(c.displayName, 44.dp, online = c.online)
                    }
                },
                headlineContent = { Text(c.displayName, fontSize = 17.sp, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                supportingContent = {
                    val parts = listOfNotNull(
                        if (c.alias != null) c.name else null,
                        "@${c.id}",
                        if (c.online) "접속 중" else null,
                    )
                    Text(parts.joinToString(" · "), color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                },
                trailingContent = {
                    if (editing) {
                        IconButton(onClick = { onEdit(c) }) { Icon(Icons.Default.Edit, "${c.displayName} 편집") }
                    } else {
                        Row {
                            IconButton(onClick = { onCall(c.id, false) }) { Icon(Icons.Default.Call, "음성통화", tint = Green) }
                            IconButton(onClick = { onCall(c.id, true) }) { Icon(Icons.Default.Videocam, "영상통화", tint = Green) }
                        }
                    }
                },
            )
            HorizontalDivider()
        }
    }
}

/** 친구 한 명 편집: 별명(나에게만 보이는 이름) 바꾸기, 친구 삭제 */
@Composable
private fun ContactEditDialog(
    contact: Contact,
    onDismiss: () -> Unit,
    onSave: suspend (String) -> Unit,
    onDelete: suspend () -> Unit,
) {
    var alias by remember { mutableStateOf(contact.alias.orEmpty()) }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var confirmDelete by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    fun run(action: suspend () -> Unit) {
        busy = true
        scope.launch {
            try {
                action()
            } catch (e: Exception) {
                error = e.message
            } finally {
                busy = false
            }
        }
    }

    if (confirmDelete) {
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text("친구 삭제") },
            text = {
                Column {
                    Text("${contact.displayName}(@${contact.id})님을 친구 목록에서 삭제할까요? 대화방과 메시지는 그대로 남습니다.")
                    error?.let { Spacer(Modifier.height(8.dp)); Text(it, color = MaterialTheme.colorScheme.error) }
                }
            },
            confirmButton = { TextButton(enabled = !busy, onClick = { run(onDelete) }) { Text("삭제", color = Red) } },
            dismissButton = { TextButton(onClick = { confirmDelete = false; error = null }) { Text("취소") } },
        )
        return
    }

    val trimmed = alias.trim()
    val changed = trimmed != contact.alias.orEmpty()
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Avatar(trimmed.ifEmpty { contact.name }, 40.dp)
                Spacer(Modifier.width(12.dp))
                Column {
                    Text(contact.name, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text("@${contact.id}", fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        },
        text = {
            Column {
                OutlinedTextField(
                    value = alias,
                    onValueChange = { alias = it.filter { ch -> !ch.isISOControl() }.take(20); error = null },
                    label = { Text("별명") },
                    placeholder = { Text(contact.name) },
                    supportingText = { Text(error ?: "나에게만 보이는 이름입니다. 비우면 원래 이름으로 보입니다") },
                    isError = error != null,
                    singleLine = true,
                    trailingIcon = {
                        if (alias.isNotEmpty()) IconButton(onClick = { alias = "" }) { Icon(Icons.Default.Close, "별명 지우기") }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                Spacer(Modifier.height(4.dp))
                TextButton(onClick = { confirmDelete = true; error = null }, enabled = !busy) {
                    Icon(Icons.Default.PersonRemove, null, tint = Red)
                    Spacer(Modifier.width(8.dp))
                    Text("친구 삭제", color = Red)
                }
            }
        },
        confirmButton = {
            TextButton(enabled = changed && !busy, onClick = { run { onSave(trimmed) } }) { Text("저장") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("취소") } },
    )
}

@Composable
private fun RoomsTab(rooms: List<Room>, onOpen: (Long) -> Unit) {
    if (rooms.isEmpty()) {
        EmptyText("친구를 눌러 대화를 시작하거나\n+ 버튼으로 단체방을 만드세요")
        return
    }
    LazyColumn(Modifier.fillMaxSize()) {
        items(rooms, key = { it.id }) { r ->
            ListItem(
                modifier = Modifier.clickable { onOpen(r.id) },
                leadingContent = { Avatar(r.name, 48.dp, group = r.isGroup) },
                headlineContent = {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(r.name, fontSize = 17.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                        if (r.isGroup) Text("  ${r.members.size}", color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 14.sp)
                    }
                },
                supportingContent = {
                    val call = r.activeCall
                    if (call != null) {
                        Text("${if (call.video) "영상" else "음성"}통화 중 · ${call.participants.size}명", color = Green)
                    } else {
                        Text(r.lastMessage?.body ?: "", maxLines = 1, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                },
                trailingContent = {
                    Column(horizontalAlignment = Alignment.End) {
                        r.lastMessage?.let { Text(formatListTime(it.createdAt), fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                        Spacer(Modifier.height(4.dp))
                        UnreadBadge(r.unread)
                    }
                },
            )
            HorizontalDivider()
        }
    }
}

@Composable
private fun EmptyText(text: String) {
    Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
        Text(text, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
    }
}

@Composable
private fun AddContactDialog(
    onDismiss: () -> Unit,
    onSearch: suspend (String) -> List<UserResult>,
    /** 검색 결과에서 추가 (대화상자는 열린 채로 둔다) */
    onAddUser: suspend (String) -> Unit,
    /** 입력한 아이디로 추가 (추가하면 대화상자를 닫는다) */
    onAdd: suspend (String) -> Unit,
    onScanQr: () -> Unit,
) {
    var query by remember { mutableStateOf("") }
    var results by remember { mutableStateOf<List<UserResult>?>(null) }
    var searching by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    val added = remember { mutableStateListOf<String>() }
    val scope = rememberCoroutineScope()
    val q = query.trim()
    // 입력이 멈추면 검색 (입력이 바뀌면 이전 검색은 취소된다)
    LaunchedEffect(q) {
        if (q.length < 2) {
            results = null
            searching = false
            return@LaunchedEffect
        }
        searching = true
        delay(300)
        try {
            results = onSearch(q)
            error = null
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            error = e.message
        } finally {
            searching = false
        }
    }
    val idCandidate = q.lowercase()
    val idValid = idCandidate.length in 4..20 && idCandidate.all { it in 'a'..'z' || it in '0'..'9' || it == '_' }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("친구 추가") },
        text = {
            Column {
                OutlinedTextField(
                    value = query,
                    onValueChange = { query = it.take(40); error = null },
                    label = { Text("아이디 또는 이름으로 검색") },
                    leadingIcon = { Icon(Icons.Default.Search, null) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Spacer(Modifier.height(8.dp))
                val list = results
                when {
                    q.length < 2 -> Text(
                        "두 글자 이상 입력하면 사용자를 찾습니다. 검색을 꺼 둔 사용자는 정확한 아이디나 QR 코드로 추가하세요.",
                        fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    list == null -> Text(if (searching) "찾는 중..." else "", fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    list.isEmpty() -> Text(
                        "'$q'에 맞는 사용자가 없습니다." + if (idValid) " 정확한 아이디라면 [아이디로 추가]를 누르세요." else "",
                        fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    else -> LazyColumn(Modifier.fillMaxWidth().heightIn(max = 280.dp)) {
                        items(list, key = { it.id }) { u ->
                            val isFriend = u.contact || u.id in added
                            Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                                Avatar(u.name, 36.dp)
                                Spacer(Modifier.width(10.dp))
                                Column(Modifier.weight(1f)) {
                                    Text(u.name, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    Text("@${u.id}", fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                                if (isFriend) {
                                    Text("친구", fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(horizontal = 12.dp))
                                } else {
                                    TextButton(enabled = !busy, onClick = {
                                        busy = true
                                        scope.launch {
                                            try {
                                                onAddUser(u.id)
                                                added.add(u.id)
                                            } catch (e: Exception) {
                                                error = e.message
                                            } finally {
                                                busy = false
                                            }
                                        }
                                    }) { Text("추가") }
                                }
                            }
                        }
                    }
                }
                error?.let {
                    Spacer(Modifier.height(8.dp))
                    Text(it, color = MaterialTheme.colorScheme.error)
                }
                Spacer(Modifier.height(8.dp))
                OutlinedButton(onClick = onScanQr, modifier = Modifier.fillMaxWidth()) {
                    Icon(Icons.Default.QrCodeScanner, null)
                    Spacer(Modifier.width(8.dp))
                    Text("QR 코드 스캔으로 추가")
                }
            }
        },
        confirmButton = {
            TextButton(
                enabled = idValid && !busy,
                onClick = {
                    busy = true
                    scope.launch {
                        try {
                            onAdd(idCandidate)
                        } catch (e: Exception) {
                            error = e.message
                        } finally {
                            busy = false
                        }
                    }
                },
            ) { Text("아이디로 추가") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("닫기") } },
    )
}
