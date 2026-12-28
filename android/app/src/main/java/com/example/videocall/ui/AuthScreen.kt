package com.example.videocall.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.example.videocall.Prefs
import com.example.videocall.auth.AuthException
import com.example.videocall.auth.AuthRepository
import com.example.videocall.auth.SsoStep
import com.example.videocall.signaling.ConnectionState
import kotlinx.coroutines.launch

/** 로그인: Begent 계정(SSO). 처음 들어온 Begent 계정이면 기존 계정 연결 / 새로 시작을 고른다 */
@Composable
fun AuthScreen(auth: AuthRepository, prefs: Prefs, conn: ConnectionState) {
    val step by auth.ssoStep.collectAsStateWithLifecycle()
    var error by remember { mutableStateOf<String?>(null) }
    var opening by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    LaunchedEffect(conn) {
        when (conn) {
            ConnectionState.AuthFailed -> error = "로그인이 만료되었습니다. 다시 로그인하세요"
            ConnectionState.Replaced -> error = "다른 기기에서 로그인되어 로그아웃되었습니다"
            else -> Unit
        }
    }
    LaunchedEffect(step) {
        (step as? SsoStep.Failed)?.let { error = it.message }
    }

    Column(
        Modifier
            .fillMaxSize()
            .safeDrawingPadding()
            .verticalScroll(rememberScrollState())
            .padding(24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Spacer(Modifier.height(32.dp))
        Icon(Icons.Default.Videocam, null, Modifier.size(72.dp), tint = Green)
        Text("영상통화", fontSize = 28.sp, fontWeight = FontWeight.Bold)
        Spacer(Modifier.height(28.dp))

        when (val s = step) {
            is SsoStep.NeedLink -> LinkAccount(s, prefs, auth) { error = it }
            SsoStep.Busy -> {
                CircularProgressIndicator()
                Spacer(Modifier.height(12.dp))
                Text("로그인하는 중...", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            else -> {
                Button(
                    onClick = {
                        error = null
                        opening = true
                        scope.launch {
                            try {
                                auth.startSso(context)
                            } catch (e: AuthException) {
                                error = e.message
                            } finally {
                                opening = false
                            }
                        }
                    },
                    enabled = !opening,
                    modifier = Modifier.fillMaxWidth().height(52.dp),
                ) {
                    if (opening) CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
                    else Text("Begent 계정으로 로그인")
                }
                Spacer(Modifier.height(10.dp))
                Text(
                    "계정이 없으면 로그인 화면에서 가입할 수 있습니다",
                    fontSize = 13.sp,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        error?.let {
            Spacer(Modifier.height(16.dp))
            Text(it, color = MaterialTheme.colorScheme.error, textAlign = TextAlign.Center)
        }
    }
}

/** 처음 들어온 Begent 계정: 예전 영상통화 아이디를 연결하거나 새로 시작 */
@Composable
private fun LinkAccount(step: SsoStep.NeedLink, prefs: Prefs, auth: AuthRepository, onError: (String?) -> Unit) {
    var userId by rememberSaveable { mutableStateOf(prefs.lastUserId) }
    var password by rememberSaveable { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val idValid = Regex("^[a-z0-9_]{4,20}$").matches(userId)
    val canLink = !busy && idValid && password.isNotEmpty()

    fun run(block: suspend () -> Unit) {
        busy = true
        onError(null)
        scope.launch {
            try {
                block()
            } catch (e: AuthException) {
                onError(e.message)
            } finally {
                busy = false
            }
        }
    }

    Text(
        if (step.name.isNotBlank()) "${step.name}님, 환영합니다" else "환영합니다",
        fontSize = 20.sp,
        fontWeight = FontWeight.SemiBold,
    )
    Text("영상통화를 예전에 쓰셨나요?", color = MaterialTheme.colorScheme.onSurfaceVariant)
    Spacer(Modifier.height(16.dp))

    Text("기존 계정 연결", fontWeight = FontWeight.SemiBold, modifier = Modifier.fillMaxWidth())
    Spacer(Modifier.height(4.dp))
    OutlinedTextField(
        value = userId,
        onValueChange = { userId = it.lowercase().filter { c -> c.isLetterOrDigit() || c == '_' }.take(20) },
        label = { Text("예전 아이디") },
        singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii, imeAction = ImeAction.Next),
        modifier = Modifier.fillMaxWidth(),
    )
    Spacer(Modifier.height(8.dp))
    OutlinedTextField(
        value = password,
        onValueChange = { password = it.take(128) },
        label = { Text("예전 비밀번호") },
        singleLine = true,
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
        keyboardActions = KeyboardActions(onDone = { if (canLink) run { auth.linkExisting(userId, password) } }),
        modifier = Modifier.fillMaxWidth(),
    )
    Spacer(Modifier.height(8.dp))
    OutlinedButton(
        onClick = { run { auth.linkExisting(userId, password) } },
        enabled = canLink,
        modifier = Modifier.fillMaxWidth().height(48.dp),
    ) { Text("기존 계정 연결") }
    Text(
        "친구와 대화 내용이 그대로 이어집니다. 한 번만 확인합니다",
        fontSize = 13.sp,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.fillMaxWidth(),
    )

    Row(Modifier.fillMaxWidth().padding(vertical = 16.dp), verticalAlignment = Alignment.CenterVertically) {
        HorizontalDivider(Modifier.weight(1f))
        Text("  처음이라면  ", fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
        HorizontalDivider(Modifier.weight(1f))
    }
    Button(
        onClick = { run { auth.linkNew() } },
        enabled = !busy,
        modifier = Modifier.fillMaxWidth().height(52.dp),
    ) {
        if (busy) CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp) else Text("새로 시작하기")
    }
    if (step.username.isNotBlank()) {
        Text(
            "아이디 @${step.username} 로 새로 만듭니다 (이미 있으면 숫자가 붙습니다)",
            fontSize = 13.sp,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
    }
    TextButton(onClick = { auth.cancelSso() }) { Text("취소") }
}
