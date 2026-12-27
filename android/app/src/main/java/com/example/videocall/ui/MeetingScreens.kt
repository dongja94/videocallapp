package com.example.videocall.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.widget.Toast
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Link
import androidx.compose.material.icons.filled.Share
import androidx.compose.material.icons.filled.VideoCall
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.videocall.BuildConfig
import com.example.videocall.model.Room
import kotlinx.coroutines.launch

// ----------------------------------------------------------------------
// 회의 링크
// ----------------------------------------------------------------------

private val CODE_PATTERN = Regex("[a-z]{3}-[a-z]{4}-[a-z]{3}")

fun meetingUrl(code: String) = "${BuildConfig.SERVER_URL}/m/$code"

/** 붙여 넣은 회의 링크(https://…/m/코드, videocall://meet/코드)나 코드에서 코드만 꺼낸다 */
fun parseMeetingInput(text: String): String? = CODE_PATTERN.find(text.trim().lowercase())?.value

/** 초대 링크를 다른 앱(메신저, 메일 등)으로 보낸다 */
fun shareInviteLink(context: Context, roomName: String, code: String, meeting: Boolean) {
    val url = meetingUrl(code)
    val text = if (meeting) "[$roomName] 회의에 참여하세요\n$url" else "[$roomName] 대화방 초대 링크\n$url"
    val send = Intent(Intent.ACTION_SEND)
        .setType("text/plain")
        .putExtra(Intent.EXTRA_TEXT, text)
    context.startActivity(Intent.createChooser(send, "초대 링크 보내기"))
}

fun copyInviteLink(context: Context, code: String) {
    val clipboard = context.getSystemService(ClipboardManager::class.java)
    clipboard.setPrimaryClip(ClipData.newPlainText("회의 링크", meetingUrl(code)))
    // Android 13 이상은 시스템이 복사 알림을 직접 보여 준다
    if (android.os.Build.VERSION.SDK_INT < 33) Toast.makeText(context, "링크를 복사했습니다", Toast.LENGTH_SHORT).show()
}

// ----------------------------------------------------------------------
// 회의 탭
// ----------------------------------------------------------------------

@Composable
fun MeetingsTab(
    meetings: List<Room>,
    onNewMeeting: () -> Unit,
    onJoinByLink: () -> Unit,
    onOpen: (Long) -> Unit,
) {
    Column(Modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Button(onClick = onNewMeeting, modifier = Modifier.weight(1f)) {
                Icon(Icons.Default.VideoCall, null)
                Spacer(Modifier.width(6.dp))
                Text("새 회의")
            }
            OutlinedButton(onClick = onJoinByLink, modifier = Modifier.weight(1f)) {
                Icon(Icons.Default.Link, null)
                Spacer(Modifier.width(6.dp))
                Text("링크로 참여")
            }
        }
        HorizontalDivider()
        if (meetings.isEmpty()) {
            Column(Modifier.fillMaxSize().padding(24.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
                Text(
                    "회의를 만들면 초대 링크가 생깁니다.\n링크를 받은 사람은 앱이나 브라우저에서 바로 들어올 수 있고,\n계정이 없어도 손님으로 참여할 수 있습니다.",
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    textAlign = TextAlign.Center,
                )
            }
            return
        }
        LazyColumn(Modifier.fillMaxSize()) {
            items(meetings, key = { it.id }) { r ->
                ListItem(
                    modifier = Modifier.clickable { onOpen(r.id) },
                    leadingContent = { Avatar(r.name, 48.dp, group = true) },
                    headlineContent = {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(r.name, fontSize = 17.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                            Text("  ${r.members.size}", color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 14.sp)
                        }
                    },
                    supportingContent = {
                        val call = r.activeCall
                        when {
                            call != null -> Text("회의 진행 중 · ${call.participants.size}명", color = Green)
                            r.lastMessage != null -> Text(r.lastMessage.body, maxLines = 1, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            r.inviteCode != null -> Text(r.inviteCode, fontFamily = FontFamily.Monospace, color = MaterialTheme.colorScheme.onSurfaceVariant)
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
}

// ----------------------------------------------------------------------
// 대화상자
// ----------------------------------------------------------------------

@Composable
fun NewMeetingDialog(myName: String, onDismiss: () -> Unit, onCreate: suspend (String) -> Unit) {
    var name by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    fun create() {
        if (busy) return
        busy = true
        scope.launch {
            try {
                onCreate(name)
            } catch (e: Exception) {
                error = e.message
            } finally {
                busy = false
            }
        }
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("새 회의") },
        text = {
            Column {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it.take(40); error = null },
                    label = { Text("회의 이름 (선택)") },
                    placeholder = { Text("${myName}님의 회의") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { create() }),
                    modifier = Modifier.fillMaxWidth(),
                )
                Spacer(Modifier.height(8.dp))
                Text("만들면 초대 링크가 생깁니다. 링크가 있는 사람은 누구나 들어올 수 있습니다.", fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                error?.let {
                    Spacer(Modifier.height(8.dp))
                    Text(it, color = MaterialTheme.colorScheme.error)
                }
            }
        },
        confirmButton = { TextButton(enabled = !busy, onClick = { create() }) { Text("만들기") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("취소") } },
    )
}

/** 회의를 만든 직후: 링크 공유/복사, 바로 시작 */
@Composable
fun MeetingCreatedDialog(room: Room, onStart: () -> Unit, onOpen: () -> Unit) {
    val context = LocalContext.current
    val code = room.inviteCode
    AlertDialog(
        onDismissRequest = onOpen,
        title = { Text(room.name) },
        text = {
            Column {
                Text("회의를 만들었습니다. 링크를 보내 사람들을 초대하세요.")
                if (code != null) {
                    Spacer(Modifier.height(12.dp))
                    Text(meetingUrl(code), fontFamily = FontFamily.Monospace, fontSize = 14.sp, color = MaterialTheme.colorScheme.primary)
                    Spacer(Modifier.height(12.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = { shareInviteLink(context, room.name, code, true) }, modifier = Modifier.weight(1f)) {
                            Icon(Icons.Default.Share, null)
                            Spacer(Modifier.width(6.dp))
                            Text("공유")
                        }
                        OutlinedButton(onClick = { copyInviteLink(context, code) }, modifier = Modifier.weight(1f)) {
                            Icon(Icons.Default.ContentCopy, null)
                            Spacer(Modifier.width(6.dp))
                            Text("복사")
                        }
                    }
                }
            }
        },
        confirmButton = {
            Button(onClick = onStart, colors = ButtonDefaults.buttonColors(containerColor = Green)) {
                Icon(Icons.Default.Videocam, null)
                Spacer(Modifier.width(6.dp))
                Text("지금 시작")
            }
        },
        dismissButton = { TextButton(onClick = onOpen) { Text("나중에") } },
    )
}

@Composable
fun JoinMeetingDialog(onDismiss: () -> Unit, onJoin: suspend (String) -> Unit) {
    var text by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val code = parseMeetingInput(text)
    fun join() {
        if (busy || code == null) return
        busy = true
        scope.launch {
            try {
                onJoin(code)
            } catch (e: Exception) {
                error = e.message
            } finally {
                busy = false
            }
        }
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("링크로 참여") },
        text = {
            Column {
                OutlinedTextField(
                    value = text,
                    onValueChange = { text = it.take(300); error = null },
                    label = { Text("회의 링크 또는 코드") },
                    placeholder = { Text("abc-defg-hij") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
                    keyboardActions = KeyboardActions(onGo = { join() }),
                    modifier = Modifier.fillMaxWidth(),
                )
                error?.let {
                    Spacer(Modifier.height(8.dp))
                    Text(it, color = MaterialTheme.colorScheme.error)
                }
            }
        },
        confirmButton = { TextButton(enabled = code != null && !busy, onClick = { join() }) { Text("참여") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("취소") } },
    )
}
