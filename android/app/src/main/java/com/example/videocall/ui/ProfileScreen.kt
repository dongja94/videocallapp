package com.example.videocall.ui

import androidx.compose.runtime.LaunchedEffect
import androidx.compose.material3.Switch
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.Row
import android.widget.Toast
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Logout
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.videocall.auth.AuthRepository
import com.example.videocall.auth.Session
import kotlinx.coroutines.launch

/** 내 프로필: 이름 변경, Begent 계정 관리(비밀번호·탈퇴), 검색 노출, 로그아웃 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ProfileScreen(session: Session, auth: AuthRepository, onBack: () -> Unit) {
    val context = LocalContext.current
    val focus = LocalFocusManager.current
    val scope = rememberCoroutineScope()

    var name by rememberSaveable { mutableStateOf(session.name) }
    var nameBusy by remember { mutableStateOf(false) }
    var nameError by remember { mutableStateOf<String?>(null) }


    var confirmLogout by remember { mutableStateOf(false) }

    // 사용자 검색에 내 계정 표시 (null: 아직 불러오는 중)
    var searchable by remember { mutableStateOf<Boolean?>(null) }
    var searchableBusy by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { searchable = runCatching { auth.isSearchable() }.getOrNull() }

    val trimmed = name.trim()
    val nameValid = trimmed.length in 1..20 && trimmed.all { it.isLetterOrDigit() || it in "_. -" }
    val canSaveName = !nameBusy && nameValid && trimmed != session.name

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("내 프로필") },
                navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "뒤로") } },
            )
        },
    ) { padding ->
        Column(
            Modifier
                .fillMaxSize()
                .padding(padding)
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                Avatar(trimmed.ifEmpty { session.name }, 88.dp)
                Spacer(Modifier.height(10.dp))
                Text(session.name, fontSize = 22.sp, fontWeight = FontWeight.SemiBold)
                Text("@${session.userId}", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }

            SectionTitle("이름")
            OutlinedTextField(
                value = name,
                onValueChange = { name = it.take(20); nameError = null },
                label = { Text("표시 이름") },
                supportingText = { Text(nameError ?: "친구와 대화 상대에게 보이는 이름 (1~20자)") },
                isError = nameError != null || (name.isNotEmpty() && !nameValid),
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            Button(
                enabled = canSaveName,
                onClick = {
                    nameBusy = true
                    scope.launch {
                        try {
                            auth.updateName(trimmed)
                            name = trimmed
                            focus.clearFocus()
                            Toast.makeText(context, "이름을 바꿨습니다", Toast.LENGTH_SHORT).show()
                        } catch (e: Exception) {
                            nameError = e.message
                        } finally {
                            nameBusy = false
                        }
                    }
                },
                modifier = Modifier.fillMaxWidth(),
            ) { Text(if (nameBusy) "저장하는 중..." else "이름 저장") }

            HorizontalDivider(Modifier.padding(vertical = 8.dp))

            SectionTitle("Begent 계정")
            Text(
                "비밀번호, 이메일 변경과 회원 탈퇴는 Begent 계정에서 합니다",
                fontSize = 13.sp,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            OutlinedButton(
                onClick = {
                    scope.launch {
                        try {
                            auth.openAccountPage(context)
                        } catch (e: Exception) {
                            Toast.makeText(context, e.message, Toast.LENGTH_SHORT).show()
                        }
                    }
                },
                modifier = Modifier.fillMaxWidth(),
            ) { Text("Begent 계정 관리") }

            HorizontalDivider(Modifier.padding(vertical = 8.dp))

            SectionTitle("개인정보")
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("사용자 검색에 내 계정 표시")
                    Text(
                        "끄면 다른 사람이 이름이나 아이디로 검색해도 나오지 않습니다. 정확한 아이디나 QR 코드로는 계속 친구 추가할 수 있습니다",
                        fontSize = 13.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Spacer(Modifier.width(12.dp))
                Switch(
                    checked = searchable ?: true,
                    enabled = searchable != null && !searchableBusy,
                    onCheckedChange = { on ->
                        searchableBusy = true
                        scope.launch {
                            try {
                                searchable = auth.setSearchable(on)
                                Toast.makeText(
                                    context,
                                    if (searchable == true) "이제 사용자 검색에 내 계정이 나옵니다" else "사용자 검색에 내 계정이 나오지 않습니다",
                                    Toast.LENGTH_SHORT,
                                ).show()
                            } catch (e: Exception) {
                                Toast.makeText(context, e.message, Toast.LENGTH_SHORT).show()
                            } finally {
                                searchableBusy = false
                            }
                        }
                    },
                )
            }

            HorizontalDivider(Modifier.padding(vertical = 8.dp))

            OutlinedButton(onClick = { confirmLogout = true }, modifier = Modifier.fillMaxWidth()) {
                Icon(Icons.AutoMirrored.Filled.Logout, null)
                Spacer(Modifier.padding(start = 8.dp))
                Text("로그아웃")
            }
        }
    }

    if (confirmLogout) {
        AlertDialog(
            onDismissRequest = { confirmLogout = false },
            title = { Text("로그아웃") },
            text = { Text("로그아웃하면 전화와 메시지 알림을 받을 수 없습니다. 로그아웃할까요?") },
            confirmButton = { TextButton(onClick = { confirmLogout = false; auth.logout() }) { Text("로그아웃") } },
            dismissButton = { TextButton(onClick = { confirmLogout = false }) { Text("취소") } },
        )
    }
}

@Composable
private fun SectionTitle(text: String) {
    Text(text, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.primary)
}
