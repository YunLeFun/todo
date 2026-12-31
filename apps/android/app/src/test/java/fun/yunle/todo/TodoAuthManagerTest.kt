package `fun`.yunle.todo

import android.net.Uri
import `fun`.yunle.todo.auth.AuthErrorMessages
import `fun`.yunle.todo.auth.AuthReauthReason
import `fun`.yunle.todo.auth.AuthSessionStorage
import `fun`.yunle.todo.auth.AuthStatus
import `fun`.yunle.todo.auth.CallbackParseResult
import `fun`.yunle.todo.auth.KeystoreAuthSessionStorage
import `fun`.yunle.todo.auth.OAuthClient
import `fun`.yunle.todo.auth.OAuthTokenException
import `fun`.yunle.todo.auth.PendingAuthFlow
import `fun`.yunle.todo.auth.PersistedAuthSession
import `fun`.yunle.todo.auth.PkceUtils
import `fun`.yunle.todo.auth.ReauthRequiredException
import `fun`.yunle.todo.auth.SessionSwitchedException
import `fun`.yunle.todo.auth.TodoAuthManager
import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.data.TodoRepository
import `fun`.yunle.todo.data.local.SqliteTodoLocalStore
import `fun`.yunle.todo.data.model.MutationSuccessResponse
import `fun`.yunle.todo.data.model.QueuedMutation
import `fun`.yunle.todo.data.model.SyncPageResponse
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoRecord
import `fun`.yunle.todo.data.model.TodoRecordKind
import `fun`.yunle.todo.data.sync.HttpTodoApiClient
import `fun`.yunle.todo.data.sync.TodoApiClient
import `fun`.yunle.todo.data.sync.TodoSyncEngine
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class TodoAuthManagerTest {
    @Test
    fun accountUsageIsScopedToTheOfficialSession() = runTest {
        val storage = InMemoryAuthSessionStorage { 1000L }
        storage.writeSession(PersistedAuthSession(uid = "u", sessionId = "s", refreshToken = "r", updatedAt = 1000L))
        var calls = 0
        lateinit var manager: TodoAuthManager
        var logout = false
        val oauth = OAuthClient(connectionFactory = { url ->
            FakeHttpConnection(url) {
                calls++
                when {
                    url.path.endsWith("/oauth2/token") -> FakeResponse(200, """{"access_token":"a","refresh_token":"r","expires_in":300,"token_type":"Bearer"}""")
                    url.path.endsWith("/summary") -> {
                        if (logout) manager.signOut()
                        FakeResponse(200, """{"uid":"u","schemaVersion":1,"business":"todo","period":{"kind":"month","timeZone":"Asia/Shanghai","startAt":1,"endAt":2},"aiPoints":{"chargedMicroPoints":30,"refundedMicroPoints":10,"netChargedMicroPoints":20,"transactionCount":2}}""")
                    }
                    else -> FakeResponse(200, if (url.query.contains("cursor=next")) """{"uid":"u","schemaVersion":1,"business":"todo","items":[{"id":"i","type":"refund","scope":"s","taskId":null,"appId":"todo","chargedMicroPoints":-10,"availableDelta":10,"createdAt":1}],"nextCursor":"next"}""".replace("\"next\"", "null") else """{"uid":"u","schemaVersion":1,"business":"todo","items":[{"id":"i","type":"refund","scope":"s","taskId":null,"appId":"todo","chargedMicroPoints":-10,"availableDelta":10,"createdAt":1}],"nextCursor":"next"}""")
                }
            }
        })
        val custom = TodoAuthManager(storage, oauth, deploymentId = "private")
        assertTrue(runCatching { custom.fetchUsageSummary("u", "s") }.isFailure)
        assertEquals(0, calls)
        manager = TodoAuthManager(storage, oauth, nowMs = { 1000L })
        assertEquals(20L, manager.fetchUsageSummary("u", "s").aiPoints.netChargedMicroPoints)
        val first = `fun`.yunle.todo.ui.UsageHistory().append(manager.listUsageTransactions("u", "s", null), "u")
        val last = first.append(manager.listUsageTransactions("u", "s", first.cursor), "u")
        assertEquals(1, last.items.size)
        assertNull(last.cursor)
        logout = true
        assertTrue(runCatching { manager.fetchUsageSummary("u", "s") }.exceptionOrNull() is CancellationException)
    }

    @Test
    fun admissionErrorsUseTrustedRecoveryMessages() {
        assertTrue(
            OAuthTokenException(403, "ADMISSION_INCONSISTENT", "raw", java.util.Locale.SIMPLIFIED_CHINESE)
                .message.contains("无需更换手机号"),
        )
        assertFalse(
            OAuthTokenException(403, "unknown", "raw", java.util.Locale.SIMPLIFIED_CHINESE)
                .message.contains("手机号"),
        )
        assertEquals("retry", OAuthTokenException(503, "unknown", "retry", java.util.Locale.SIMPLIFIED_CHINESE).message)

        assertTrue(
            OAuthTokenException(403, "ADMISSION_INCONSISTENT", "raw", java.util.Locale.US)
                .message.lowercase().contains("phone number"),
        )
        assertFalse(
            OAuthTokenException(403, "unknown", "raw", java.util.Locale.US)
                .message.lowercase().contains("phone"),
        )
    }


    @Test
    fun pkceChallengeMatchesRfc7636TestVector() {
        val verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
        val expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        assertEquals(expected, PkceUtils.computeCodeChallenge(verifier))
    }

    @Test
    fun keystoreStorageFailsClosedWhenKeystoreUnavailable() {
        val context = RuntimeEnvironment.getApplication()
        val storage = KeystoreAuthSessionStorage(context)
        var failedClosed = false
        try {
            storage.writeSession(
                PersistedAuthSession(
                    uid = "uid-1",
                    sessionId = "sess-1",
                    refreshToken = "rt-1",
                    updatedAt = 1_000L,
                ),
            )
        } catch (_: SecurityException) {
            failedClosed = true
        }
        assertTrue(failedClosed)
    }

    @Test
    fun parseCallbackUriValidatesAuthorityMalformedEncodingIssuerAndState() {
        val client = OAuthClient()
        val ok = client.parseCallbackUri(
            Uri.parse("fun.yunle.todo:/oauth/callback?code=auth-code-1&state=st-1&iss=https%3A%2F%2Fauth.yunle.fun%2Fapi%2Fauth"),
        )
        assertTrue(ok is CallbackParseResult.Success)
        ok as CallbackParseResult.Success
        assertEquals("auth-code-1", ok.code)
        assertEquals("st-1", ok.state)

        val badAuthority = client.parseCallbackUri(
            Uri.parse("fun.yunle.todo://evil.example/oauth/callback?code=c&state=s"),
        )
        assertTrue(badAuthority is CallbackParseResult.Failure)

        val malformedPercent = client.parseCallbackUri(
            Uri.parse("fun.yunle.todo:/oauth/callback?code=%ZZ&state=s"),
        )
        assertTrue(malformedPercent is CallbackParseResult.Failure)

        val badIssuer = client.parseCallbackUri(
            Uri.parse("fun.yunle.todo:/oauth/callback?code=c&state=s&iss=https%3A%2F%2Fevil.example"),
        )
        assertTrue(badIssuer is CallbackParseResult.Failure)

        val denied = client.parseCallbackUri(
            Uri.parse("fun.yunle.todo:/oauth/callback?error=access_denied&error_description=User+cancelled"),
        )
        assertTrue(denied is CallbackParseResult.Failure)

        val duplicateKeys = client.parseCallbackUri(
            Uri.parse("fun.yunle.todo:/oauth/callback?code=c1&code=c2&state=s"),
        )
        assertTrue(duplicateKeys is CallbackParseResult.Failure)

        val customClient = OAuthClient(
            authOrigin = "https://todo.home.arpa",
            apiOrigin = "https://todo.home.arpa",
            callbackScheme = "my.self.todo",
            callbackPath = "/custom/cb",
        )
        val customOk = customClient.parseCallbackUri(
            Uri.parse("my.self.todo:/custom/cb?code=c-self&state=st-self&iss=https%3A%2F%2Ftodo.home.arpa%2Fapi%2Fauth"),
        )
        assertTrue(customOk is CallbackParseResult.Success)
    }

    @Test
    fun mismatchedCallbackDoesNotCancelNewerPendingFlow() = runTest {
        var now = 1_000_000L
        val storage = InMemoryAuthSessionStorage { now }
        val oauthClient = OAuthClient(
            connectionFactory = { url ->
                when {
                    url.path.endsWith("/oauth2/token") -> FakeHttpConnection(url) {
                        FakeResponse(200, """{"access_token":"acc-new","refresh_token":"ref-new","token_type":"Bearer","expires_in":300}""")
                    }
                    url.path.endsWith("/v1/todos/sync") -> FakeHttpConnection(url) {
                        FakeResponse(200, """{"records":[],"cursor":"0","hasMore":false}""", mapOf("Yunle-Todo-Subject" to "uid-new"))
                    }
                    url.path.endsWith("/oauth2/userinfo") -> FakeHttpConnection(url) {
                        FakeResponse(200, """{"sub":"uid-new","name":"新用户"}""")
                    }
                    else -> error("Unexpected URL: $url")
                }
            },
        )
        val manager = TodoAuthManager(storage = storage, oauthClient = oauthClient, nowMs = { now })

        val url = manager.beginAuthUrl()
        val validState = Uri.parse(url).getQueryParameter("state")!!

        // Delayed callback from an older login attempt with mismatched state must fail without wiping active flow.
        val staleRes = manager.completeCallback(Uri.parse("fun.yunle.todo:/oauth/callback?code=c-old&state=wrong-state"))
        assertTrue(staleRes.isFailure)

        // Malformed %ZZ callback must fail gracefully without uncaught exception or wiping active flow.
        val malformedRes = manager.completeCallback(Uri.parse("fun.yunle.todo:/oauth/callback?code=%ZZ&state=$validState"))
        assertTrue(malformedRes.isFailure)

        // Legitimate callback still succeeds because the newer pending flow was preserved.
        val okRes = manager.completeCallback(Uri.parse("fun.yunle.todo:/oauth/callback?code=c-new&state=$validState"))
        assertTrue(okRes.isSuccess)
        assertEquals("uid-new", okRes.getOrThrow().uid)
    }

    @Test
    fun completeCallbackExchangesCodeProbesSubjectAndRotatesRefreshToken() = runTest {
        var now = 1_000_000L
        val storage = InMemoryAuthSessionStorage { now }
        var refreshStatus = 200

        val oauthClient = OAuthClient(
            connectionFactory = { url ->
                when {
                    url.path.endsWith("/oauth2/token") -> FakeHttpConnection(url) { reqBody ->
                        if (reqBody.contains("grant_type=authorization_code")) {
                            FakeResponse(
                                200,
                                """{"access_token":"acc-1","refresh_token":"ref-1","token_type":"Bearer","expires_in":300}""",
                            )
                        } else if (refreshStatus == 200) {
                            FakeResponse(
                                200,
                                """{"access_token":"acc-2","refresh_token":"ref-2","token_type":"Bearer","expires_in":300}""",
                            )
                        } else {
                            FakeResponse(
                                400,
                                """{"error":"invalid_grant","error_description":"refresh expired"}""",
                            )
                        }
                    }
                    url.path.endsWith("/v1/todos/sync") -> FakeHttpConnection(url) {
                        FakeResponse(
                            200,
                            """{"records":[],"cursor":"0","hasMore":false}""",
                            headers = mapOf("Yunle-Todo-Subject" to "uid-android-1"),
                        )
                    }
                    url.path.endsWith("/oauth2/userinfo") -> FakeHttpConnection(url) {
                        FakeResponse(
                            200,
                            """{"sub":"uid-android-1","name":"云游君","picture":"https://api.yunle.fun/v1/avatars/android.webp"}""",
                        )
                    }
                    else -> error("Unexpected URL: $url")
                }
            },
        )

        val authManager = TodoAuthManager(storage = storage, oauthClient = oauthClient, nowMs = { now })

        val authorizeUrl = authManager.beginAuthUrl(switchAccount = false)
        assertTrue(authorizeUrl.contains("client_id=todo-android"))
        assertTrue(authorizeUrl.contains("code_challenge_method=S256"))
        assertTrue(Uri.parse(authorizeUrl).getQueryParameter("scope")?.split(" ")?.contains("profile") == true)

        val state = Uri.parse(authorizeUrl).getQueryParameter("state")!!
        val callbackUri = Uri.parse("fun.yunle.todo:/oauth/callback?code=code-123&state=$state")
        val result = authManager.completeCallback(callbackUri)
        assertTrue(result.isSuccess)
        val snap = result.getOrThrow()
        assertEquals("uid-android-1", snap.uid)
        assertEquals("云游君", snap.displayName)
        assertEquals("https://api.yunle.fun/v1/avatars/android.webp", snap.avatarUrl)
        assertNotNull(snap.sessionId)
        assertEquals(AuthStatus.AUTHENTICATED, authManager.snapshot.value.status)

        assertEquals("acc-1", authManager.getAccessToken(forceRefresh = false, expectedUid = "uid-android-1", expectedSessionId = snap.sessionId))
        assertEquals("acc-2", authManager.getAccessToken(forceRefresh = true, expectedUid = "uid-android-1", expectedSessionId = snap.sessionId))

        refreshStatus = 400
        var reauthThrown = false
        try {
            authManager.getAccessToken(forceRefresh = true, expectedUid = "uid-android-1", expectedSessionId = snap.sessionId)
        } catch (_: ReauthRequiredException) {
            reauthThrown = true
        }
        assertTrue(reauthThrown)
        assertEquals(AuthStatus.REAUTH_REQUIRED, authManager.snapshot.value.status)
    }

    @Test
    fun accountSwitchDuringInflightRefreshDoesNotOverwriteNewSession() = runTest {
        var now = 1_000_000L
        val storage = InMemoryAuthSessionStorage { now }
        val refreshGate = CompletableDeferred<Unit>()
        val refreshStarted = CompletableDeferred<Unit>()

        val oauthClient = OAuthClient(
            connectionFactory = { url ->
                when {
                    url.path.endsWith("/oauth2/token") -> FakeHttpConnection(url) { reqBody ->
                        if (reqBody.contains("refresh_token=ref-a")) {
                            refreshStarted.complete(Unit)
                            kotlinx.coroutines.runBlocking { refreshGate.await() }
                            FakeResponse(400, """{"error":"invalid_grant","error_description":"stale"}""")
                        } else {
                            FakeResponse(200, """{"access_token":"acc-b","refresh_token":"ref-b","token_type":"Bearer","expires_in":300}""")
                        }
                    }
                    url.path.endsWith("/v1/todos/sync") -> FakeHttpConnection(url) {
                        FakeResponse(200, """{"records":[],"cursor":"0","hasMore":false}""", mapOf("Yunle-Todo-Subject" to "uid-b"))
                    }
                    url.path.endsWith("/oauth2/userinfo") -> FakeHttpConnection(url) {
                        FakeResponse(404, "")
                    }
                    else -> error("Unexpected URL: $url")
                }
            },
        )

        storage.writeSession(PersistedAuthSession(uid = "uid-a", sessionId = "sess-a", refreshToken = "ref-a", updatedAt = now))
        val manager = TodoAuthManager(storage = storage, oauthClient = oauthClient, nowMs = { now })

        var refreshError: Throwable? = null
        val refreshJob = launch {
            try {
                manager.getAccessToken(forceRefresh = true, expectedUid = "uid-a", expectedSessionId = "sess-a")
            } catch (t: Throwable) {
                refreshError = t
            }
        }

        refreshStarted.await()
        // Switch directly to account B while A's refresh network request is in flight.
        val urlB = manager.beginAuthUrl(switchAccount = true)
        assertEquals("login consent select_account", Uri.parse(urlB).getQueryParameter("prompt"))
        val stateB = Uri.parse(urlB).getQueryParameter("state")!!
        val resB = manager.completeCallback(Uri.parse("fun.yunle.todo:/oauth/callback?code=code-b&state=$stateB"))
        assertTrue(resB.isSuccess)
        val sessB = resB.getOrThrow().sessionId

        refreshGate.complete(Unit)
        refreshJob.join()

        assertTrue(refreshError is SessionSwitchedException)
        assertEquals(AuthStatus.AUTHENTICATED, manager.snapshot.value.status)
        assertEquals("uid-b", manager.snapshot.value.uid)
        assertEquals(sessB, storage.readSession()?.sessionId)
        assertEquals("ref-b", storage.readSession()?.refreshToken)
    }

    @Test
    fun repositoryMigratesLocalTasksDeterministicallyAndPreservesGuestCopy() = runTest {
        val context = RuntimeEnvironment.getApplication()
        val store = SqliteTodoLocalStore(context)
        val pushed = mutableListOf<QueuedMutation>()

        val fakeApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?): SyncPageResponse =
                SyncPageResponse(emptyList(), "1", false)

            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?): MutationSuccessResponse {
                pushed.add(mutation)
                return MutationSuccessResponse(
                    TodoRecord(
                        id = mutation.id,
                        kind = mutation.kind,
                        version = mutation.version + 1,
                        valueJson = mutation.valueJson,
                        updatedAt = "2026-12-01T12:00:00Z",
                    ),
                )
            }
        }

        val repo = TodoRepository(store, TodoSyncEngine(store, fakeApi))
        val localList = repo.createList("本机清单")!!
        val localTask = repo.createTask(title = "离线待办一", listId = localList.id)!!

        repo.setActiveSession("uid-cloud-1", "sess-1")
        assertEquals(1, repo.localGuestTaskCount())
        assertTrue(repo.snapshot.value.tasks.isEmpty())

        val migrated = repo.migrateLocalTasksToActiveAccount()
        assertEquals(1, migrated)
        assertEquals(0, repo.localGuestTaskCount())
        assertEquals(1, repo.snapshot.value.tasks.size)
        assertEquals(1, repo.snapshot.value.lists.size)
        assertEquals(2, repo.snapshot.value.pendingMutationCount)

        // Re-running migration must not duplicate records.
        assertEquals(0, repo.migrateLocalTasksToActiveAccount())

        // Original guest records remain preserved safely in LOCAL_UID.
        assertNotNull(store.getRecord(TodoConfig.LOCAL_UID, localTask.id))
        assertNull(store.getRecord(TodoConfig.LOCAL_UID, localTask.id)?.deletedAt)

        val syncRes = repo.syncNow()
        assertTrue(syncRes.isSuccess)
        assertEquals(2, syncRes.getOrThrow().flushedCount)
        assertEquals(0, repo.snapshot.value.pendingMutationCount)
        assertEquals(2, pushed.size)
        assertEquals(TodoRecordKind.LIST, pushed[0].kind)
        assertEquals(TodoRecordKind.TASK, pushed[1].kind)
        assertTrue(TodoJson.parseTaskValue(pushed[1].valueJson!!).title == "离线待办一")
    }

    @Test
    fun httpApiClientPassesExpectedUidAndSessionIdTo401Retry() = runTest {
        val calls = mutableListOf<Triple<Boolean, String?, String?>>()
        val client = HttpTodoApiClient(
            apiOrigin = "https://todo-api.yunle.fun",
            tokenProvider = { forceRefresh, expectedUid, expectedSessionId ->
                calls.add(Triple(forceRefresh, expectedUid, expectedSessionId))
                if (forceRefresh) "fresh-tok" else "expired-tok"
            },
            connectionFactory = { url ->
                FakeHttpConnection(url) {
                    if (calls.size == 1) {
                        FakeResponse(401, """{"error":"unauthorized"}""")
                    } else {
                        FakeResponse(200, """{"records":[],"cursor":"1","hasMore":false}""", mapOf("Yunle-Todo-Subject" to "uid-x"))
                    }
                }
            },
        )
        val res = client.sync(cursor = "0", limit = 10, expectedUid = "uid-x", expectedSessionId = "sess-x")
        assertEquals("1", res.cursor)
        assertEquals(
            listOf(
                Triple(false, "uid-x", "sess-x"),
                Triple(true, "uid-x", "sess-x"),
            ),
            calls,
        )
    }

    @Test
    fun legacyPlaintextBlobIsDeletedOnReadSession() {
        val context = RuntimeEnvironment.getApplication()
        val prefs = context.getSharedPreferences("yunle_todo_auth_secure", android.content.Context.MODE_PRIVATE)
        prefs.edit().putString("session_v1", "plain:v1:eyJ1aWQiOiJ1MSIsInJlZnJlc2hUb2tlbiI6InIxIn0=").commit()

        val storage = KeystoreAuthSessionStorage(context)
        assertNull(storage.readSession())
        assertNull(prefs.getString("session_v1", null))
    }

    @Test
    fun lateCallbackAfterSignOutIsDiscardedAndStaleErrorPreservesActiveFlow() = runTest {
        var now = 1_000_000L
        val storage = InMemoryAuthSessionStorage { now }
        val exchangeGate = CompletableDeferred<Unit>()
        val exchangeStarted = CompletableDeferred<Unit>()

        val oauthClient = OAuthClient(
            connectionFactory = { url ->
                when {
                    url.path.endsWith("/oauth2/token") -> FakeHttpConnection(url) {
                        exchangeStarted.complete(Unit)
                        kotlinx.coroutines.runBlocking { exchangeGate.await() }
                        FakeResponse(200, """{"access_token":"acc-late","refresh_token":"ref-late","token_type":"Bearer","expires_in":300}""")
                    }
                    url.path.endsWith("/v1/todos/sync") -> FakeHttpConnection(url) {
                        FakeResponse(200, """{"records":[],"cursor":"0","hasMore":false}""", mapOf("Yunle-Todo-Subject" to "uid-late"))
                    }
                    url.path.endsWith("/oauth2/userinfo") -> FakeHttpConnection(url) {
                        FakeResponse(404, "")
                    }
                    else -> error("Unexpected URL: $url")
                }
            },
        )

        val manager = TodoAuthManager(storage = storage, oauthClient = oauthClient, nowMs = { now })
        val authUrl = manager.beginAuthUrl(switchAccount = false)
        assertEquals("consent", Uri.parse(authUrl).getQueryParameter("prompt"))
        val state = Uri.parse(authUrl).getQueryParameter("state")!!

        // Stale denial with mismatched state must NOT wipe active flow or inject error into newer attempt.
        val staleErr = manager.completeCallback(Uri.parse("fun.yunle.todo:/oauth/callback?error=access_denied&state=other-state"))
        assertTrue(staleErr.isFailure)
        assertNull(manager.snapshot.value.errorMessage)

        var callbackResult: Result<`fun`.yunle.todo.auth.AuthSnapshot>? = null
        val job = launch {
            callbackResult = manager.completeCallback(Uri.parse("fun.yunle.todo:/oauth/callback?code=c1&state=$state"))
        }
        exchangeStarted.await()
        assertTrue(manager.snapshot.value.busy)

        // User cancels/signs out while token exchange is in flight.
        manager.signOut()
        exchangeGate.complete(Unit)
        job.join()

        assertTrue(callbackResult!!.isFailure)
        assertTrue(callbackResult!!.exceptionOrNull() is SessionSwitchedException)
        assertEquals(AuthStatus.GUEST, manager.snapshot.value.status)
        assertNull(storage.readSession())
    }

    @Test
    fun deletedCloudListCausesLaterGuestTasksToMigrateToInbox() = runTest {
        val context = RuntimeEnvironment.getApplication()
        val store = SqliteTodoLocalStore(context)
        val fakeApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?): SyncPageResponse =
                SyncPageResponse(emptyList(), "1", false)

            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?): MutationSuccessResponse =
                MutationSuccessResponse(
                    TodoRecord(
                        id = mutation.id,
                        kind = mutation.kind,
                        version = mutation.version + 1,
                        valueJson = mutation.valueJson,
                        updatedAt = "2026-12-01T12:00:00Z",
                    ),
                )
        }

        val repo = TodoRepository(store, TodoSyncEngine(store, fakeApi))
        val guestList = repo.createList("旅行")!!
        repo.createTask(title = "订机票", listId = guestList.id)!!

        repo.setActiveSession("uid-del-list", "sess-1")
        assertEquals(1, repo.migrateLocalTasksToActiveAccount())
        assertTrue(repo.syncNow().isSuccess)

        // Delete the cloud copy of the migrated list.
        val cloudListId = repo.snapshot.value.lists.single().id
        repo.deleteList(cloudListId)
        assertTrue(repo.syncNow().isSuccess)

        // Add another task to the preserved guest list in LOCAL_UID, then migrate again.
        repo.setActiveSession(TodoConfig.LOCAL_UID, null)
        repo.createTask(title = "带充电宝", listId = guestList.id)!!

        repo.setActiveSession("uid-del-list", "sess-2")
        assertEquals(1, repo.migrateLocalTasksToActiveAccount())
        val migratedSecond = repo.snapshot.value.tasks.first { it.value.title == "带充电宝" }
        assertNull(migratedSecond.value.listId)
        assertTrue(repo.syncNow().isSuccess)
    }

    @Test
    fun accountPickerDoesNotDiscardInflightRotatedRefreshToken() = runTest {
        var now = 1_000_000L
        val storage = InMemoryAuthSessionStorage { now }
        val refreshGate = CompletableDeferred<Unit>()
        val refreshStarted = CompletableDeferred<Unit>()

        val oauthClient = OAuthClient(
            connectionFactory = { url ->
                FakeHttpConnection(url) {
                    refreshStarted.complete(Unit)
                    kotlinx.coroutines.runBlocking { refreshGate.await() }
                    FakeResponse(
                        200,
                        """{"access_token":"acc-rotated","refresh_token":"ref-a2","token_type":"Bearer","expires_in":300}""",
                    )
                }
            },
        )
        storage.writeSession(PersistedAuthSession(uid = "uid-a", sessionId = "sess-a", refreshToken = "ref-a1", updatedAt = now))
        val manager = TodoAuthManager(storage = storage, oauthClient = oauthClient, nowMs = { now })

        var refreshedToken: String? = null
        val job = launch {
            refreshedToken = manager.getAccessToken(forceRefresh = true, expectedUid = "uid-a", expectedSessionId = "sess-a")
        }
        refreshStarted.await()

        // User opens account switcher (increments callbackGeneration), then cancels without completing login.
        manager.beginAuthUrl(switchAccount = true)
        storage.clearPendingFlow()

        refreshGate.complete(Unit)
        job.join()

        assertEquals("acc-rotated", refreshedToken)
        assertEquals("ref-a2", storage.readSession()?.refreshToken)
        assertEquals(AuthStatus.AUTHENTICATED, manager.snapshot.value.status)
    }

    @Test
    fun statelesOAuthErrorNeverSurfacesProviderSuppliedDescription() = runTest {
        val storage = InMemoryAuthSessionStorage { 1_000_000L }
        val manager = TodoAuthManager(storage = storage, oauthClient = OAuthClient(), nowMs = { 1_000_000L })

        val res = manager.completeCallback(
            Uri.parse("fun.yunle.todo:/oauth/callback?error=access_denied&error_description=FakePhishingPrompt"),
        )
        assertTrue(res.isFailure)
        val shown = manager.snapshot.value.errorMessage.orEmpty()
        assertTrue(shown.isNotEmpty())
        assertTrue(!shown.contains("FakePhishingPrompt"))
    }

    @Test
    fun signOutDuringAuthCallbackNeverReactivatesSignedOutAccount() = runTest {
        var now = 1_000_000L
        val storage = InMemoryAuthSessionStorage { now }
        val exchangeGate = CompletableDeferred<Unit>()
        val exchangeStarted = CompletableDeferred<Unit>()

        val oauthClient = OAuthClient(
            connectionFactory = { url ->
                when {
                    url.path.endsWith("/oauth2/token") -> FakeHttpConnection(url) {
                        exchangeStarted.complete(Unit)
                        kotlinx.coroutines.runBlocking { exchangeGate.await() }
                        FakeResponse(200, """{"access_token":"acc-1","refresh_token":"ref-1","token_type":"Bearer","expires_in":300}""")
                    }
                    url.path.endsWith("/v1/todos/sync") -> FakeHttpConnection(url) {
                        FakeResponse(200, """{"records":[],"cursor":"0","hasMore":false}""", mapOf("Yunle-Todo-Subject" to "uid-cloud"))
                    }
                    url.path.endsWith("/oauth2/userinfo") -> FakeHttpConnection(url) {
                        FakeResponse(404, "")
                    }
                    else -> error("Unexpected URL: $url")
                }
            },
        )
        val authManager = TodoAuthManager(storage = storage, oauthClient = oauthClient, nowMs = { now })
        val store = SqliteTodoLocalStore(RuntimeEnvironment.getApplication())
        val noopApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?) =
                SyncPageResponse(emptyList(), cursor, false)
            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?) =
                error("unused")
        }
        val repo = TodoRepository(store, TodoSyncEngine(store, noopApi))
        val coordinator = `fun`.yunle.todo.TodoSessionCoordinator(authManager, repo)

        val state = Uri.parse(authManager.beginAuthUrl()).getQueryParameter("state")!!
        var activated = false
        val job = launch {
            activated = coordinator.handleAuthCallback(Uri.parse("fun.yunle.todo:/oauth/callback?code=c1&state=$state"))
        }
        exchangeStarted.await()
        coordinator.signOut()
        exchangeGate.complete(Unit)
        job.join()

        assertTrue(!activated)
        assertEquals(TodoConfig.LOCAL_UID, repo.snapshot.value.activeUid)
        assertEquals(AuthStatus.GUEST, authManager.snapshot.value.status)
    }

    @Test
    fun refreshProfileIfNeededRespectsTtlAndFiltersUnsafePictures() = runTest {
        var now = 1_000_000L
        val storage = InMemoryAuthSessionStorage { now }
        storage.writeSession(
            PersistedAuthSession(
                uid = "uid-legacy",
                sessionId = "sess-1",
                refreshToken = "ref-1",
                updatedAt = 500L,
            ),
        )
        var userInfoCalls = 0
        var nextPicture = "cloud://env.bucket/avatars/unsafe.png"
        val oauthClient = OAuthClient(
            connectionFactory = { url ->
                when {
                    url.path.endsWith("/oauth2/token") -> FakeHttpConnection(url) {
                        FakeResponse(200, """{"access_token":"acc-1","refresh_token":"ref-2","token_type":"Bearer","expires_in":300}""")
                    }
                    url.path.endsWith("/oauth2/userinfo") -> FakeHttpConnection(url) {
                        userInfoCalls += 1
                        FakeResponse(200, """{"sub":"uid-legacy","nickname":"老用户","picture":"$nextPicture"}""")
                    }
                    else -> error("Unexpected URL: $url")
                }
            },
        )

        val manager = TodoAuthManager(storage = storage, oauthClient = oauthClient, nowMs = { now })
        manager.refreshProfileIfNeeded()
        assertEquals("老用户", manager.snapshot.value.displayName)
        assertNull(manager.snapshot.value.avatarUrl)
        assertEquals(1, userInfoCalls)

        // Within 15m TTL should not hit userinfo again.
        now += 60_000L
        manager.refreshProfileIfNeeded()
        assertEquals(1, userInfoCalls)

        // After TTL expires, safe https picture updates snapshot.
        nextPicture = "https://api.yunle.fun/v1/avatars/safe.webp"
        now += 16 * 60 * 1000L
        manager.refreshProfileIfNeeded()
        assertEquals("https://api.yunle.fun/v1/avatars/safe.webp", manager.snapshot.value.avatarUrl)
    }

    @Test
    fun refreshProfileHandlesClockRollbackRetry401ServerClearAndCancellation() = runTest {
        var now = 10_000_000L
        val storage = InMemoryAuthSessionStorage { now }
        storage.writeSession(
            PersistedAuthSession(
                uid = "uid-p",
                sessionId = "sess-p",
                refreshToken = "ref-p",
                updatedAt = 500L,
                displayName = "原昵称",
                avatarUrl = "https://api.yunle.fun/v1/avatars/orig.webp",
                profileUpdatedAt = 20_000_000L, // Future timestamp simulates clock rollback
            ),
        )

        var scenario = "retry-401"
        var userInfoCalls = 0
        var tokenCalls = 0
        val oauthClient = OAuthClient(
            connectionFactory = { url ->
                when {
                    url.path.endsWith("/oauth2/token") -> FakeHttpConnection(url) {
                        tokenCalls += 1
                        if (scenario == "token-401") {
                            FakeResponse(401, """{"error":"invalid_grant","error_description":"revoked"}""")
                        } else {
                            FakeResponse(200, """{"access_token":"acc-$tokenCalls","refresh_token":"ref-next","token_type":"Bearer","expires_in":300}""")
                        }
                    }
                    url.path.endsWith("/oauth2/userinfo") -> FakeHttpConnection(url) {
                        userInfoCalls += 1
                        when (scenario) {
                            "retry-401" -> if (userInfoCalls == 1) {
                                FakeResponse(401, """{"error":"expired_token"}""")
                            } else {
                                FakeResponse(200, """{"sub":"uid-p","name":"重试后昵称","picture":"https://api.yunle.fun/v1/avatars/retry.webp"}""")
                            }
                            "malformed-pic" -> FakeResponse(200, """{"sub":"uid-p","name":"新昵称","picture":"javascript:alert(1)"}""")
                            "null-clear" -> FakeResponse(200, """{"sub":"uid-p","name":"原昵称","picture":null}""")
                            "cancel" -> throw CancellationException("cancelled")
                            else -> FakeResponse(200, """{"sub":"uid-p","name":"默认"}""")
                        }
                    }
                    else -> error("Unexpected URL: $url")
                }
            },
        )

        val manager = TodoAuthManager(storage = storage, oauthClient = oauthClient, nowMs = { now })

        // Clock rollback (profileUpdatedAt > now) + 401 on /userinfo -> retries once with forceRefresh token
        manager.refreshProfileIfNeeded()
        assertEquals(2, userInfoCalls)
        assertEquals(2, tokenCalls)
        assertEquals("重试后昵称", manager.snapshot.value.displayName)
        assertEquals("https://api.yunle.fun/v1/avatars/retry.webp", manager.snapshot.value.avatarUrl)

        // Malformed picture keeps previously valid cached avatarUrl
        scenario = "malformed-pic"
        manager.refreshProfileIfNeeded(force = true)
        assertEquals("新昵称", manager.snapshot.value.displayName)
        assertEquals("https://api.yunle.fun/v1/avatars/retry.webp", manager.snapshot.value.avatarUrl)

        // Explicit server picture: null clears cached avatarUrl
        scenario = "null-clear"
        manager.refreshProfileIfNeeded(force = true)
        assertNull(manager.snapshot.value.avatarUrl)

        // CancellationException must propagate instead of being swallowed
        scenario = "cancel"
        var caughtCancel = false
        try {
            manager.refreshProfileIfNeeded(force = true)
        } catch (_: CancellationException) {
            caughtCancel = true
        }
        assertTrue(caughtCancel)

        // Opportunistic token refresh failure must not mark REAUTH_REQUIRED
        val storage2 = InMemoryAuthSessionStorage { now }
        storage2.writeSession(
            PersistedAuthSession(
                uid = "uid-p",
                sessionId = "sess-2",
                refreshToken = "ref-bad",
                updatedAt = 500L,
            ),
        )
        scenario = "token-401"
        val manager2 = TodoAuthManager(storage = storage2, oauthClient = oauthClient, nowMs = { now })
        manager2.refreshProfileIfNeeded(force = true)
        assertEquals(AuthStatus.AUTHENTICATED, manager2.snapshot.value.status)
    }

    @Test
    fun persistedSessionFromDifferentDeploymentIsIgnoredInsteadOfRefreshingCustomServer() = runTest {
        val now = 1_700_000_000_000L
        val storage = InMemoryAuthSessionStorage { now }
        storage.writeSession(
            PersistedAuthSession(
                uid = "uid-legacy",
                sessionId = "sess-legacy",
                refreshToken = "ref-legacy",
                updatedAt = 1_000L,
                deploymentId = null,
            ),
        )
        val oauthClient = OAuthClient(
            authOrigin = "https://todo.home.arpa",
            apiOrigin = "https://todo.home.arpa",
            resource = "https://todo.home.arpa",
            connectionFactory = {
                error("custom deployment must not call network refresh with official/legacy session")
            },
        )
        val manager = TodoAuthManager(
            storage = storage,
            oauthClient = oauthClient,
            nowMs = { now },
            deploymentId = "https://todo.home.arpa|https://todo.home.arpa|todo-android|https://todo.home.arpa",
        )
        assertEquals(AuthStatus.GUEST, manager.snapshot.value.status)
        manager.refreshProfileIfNeeded(force = true)
        assertEquals(AuthStatus.GUEST, manager.snapshot.value.status)
        assertNotNull(storage.readSession())
    }

    @Test
    fun sessionCoordinatorPromptsOnlyOnGuestLoginAndClearsOnConfirmOrSignOut() = runTest {
        val now = 1_000_000L
        val storage = InMemoryAuthSessionStorage { now }
        var currentSubject = "uid-android-1"
        val oauthClient = OAuthClient(
            connectionFactory = { url ->
                when {
                    url.path.endsWith("/oauth2/token") -> FakeHttpConnection(url) {
                        FakeResponse(200, """{"access_token":"acc-1","refresh_token":"ref-1","token_type":"Bearer","expires_in":300}""")
                    }
                    url.path.endsWith("/v1/todos/sync") -> FakeHttpConnection(url) {
                        FakeResponse(200, """{"records":[],"cursor":"0","hasMore":false}""", mapOf("Yunle-Todo-Subject" to currentSubject))
                    }
                    url.path.endsWith("/oauth2/userinfo") -> FakeHttpConnection(url) {
                        FakeResponse(200, """{"sub":"$currentSubject","name":"测试用户"}""")
                    }
                    else -> error("Unexpected URL: $url")
                }
            },
        )
        val authManager = TodoAuthManager(storage = storage, oauthClient = oauthClient, nowMs = { now })
        val store = SqliteTodoLocalStore(RuntimeEnvironment.getApplication())
        val noopApi = object : TodoApiClient {
            override suspend fun sync(cursor: String, limit: Int, expectedUid: String?, expectedSessionId: String?) =
                SyncPageResponse(emptyList(), cursor, false)
            override suspend fun applyMutation(mutation: QueuedMutation, expectedUid: String?, expectedSessionId: String?) =
                error("unused")
        }
        val repo = TodoRepository(store, TodoSyncEngine(store, noopApi))
        val coordinator = `fun`.yunle.todo.TodoSessionCoordinator(authManager, repo)

        val guestList = repo.createList("离线清单")!!
        repo.createTask(title = "离线待办", listId = guestList.id)!!
        assertNull(coordinator.pendingGuestMigrationPrompt.value)

        // 1. GUEST -> AUTHENTICATED emits prompt with exact counts
        val state1 = Uri.parse(authManager.beginAuthUrl()).getQueryParameter("state")!!
        assertTrue(coordinator.handleAuthCallback(Uri.parse("fun.yunle.todo:/oauth/callback?code=c1&state=$state1")))
        val prompt = coordinator.pendingGuestMigrationPrompt.value
        assertNotNull(prompt)
        assertEquals("uid-android-1", prompt!!.uid)
        assertEquals(authManager.snapshot.value.sessionId, prompt.sessionId)
        assertEquals(1, prompt.listsCount)
        assertEquals(1, prompt.tasksCount)

        // 2. Confirming migrates both records and clears prompt
        val outcome = coordinator.confirmGuestMigrationPrompt()
        assertNotNull(outcome)
        assertEquals(1, outcome!!.listsMigrated)
        assertEquals(1, outcome.tasksMigrated)
        assertNull(coordinator.pendingGuestMigrationPrompt.value)
        assertEquals(0, repo.localGuestMigratableCount())

        // 3. Re-login after signOut with no new unmigrated guest data does not emit prompt
        coordinator.signOut()
        val state2 = Uri.parse(authManager.beginAuthUrl()).getQueryParameter("state")!!
        assertTrue(coordinator.handleAuthCallback(Uri.parse("fun.yunle.todo:/oauth/callback?code=c2&state=$state2")))
        assertNull(coordinator.pendingGuestMigrationPrompt.value)

        // 4. Add another guest item, sign out -> login -> signOut clears prompt without migrating
        coordinator.signOut()
        repo.createTask(title = "暂不迁移任务")!!
        val state3 = Uri.parse(authManager.beginAuthUrl()).getQueryParameter("state")!!
        assertTrue(coordinator.handleAuthCallback(Uri.parse("fun.yunle.todo:/oauth/callback?code=c3&state=$state3")))
        assertNotNull(coordinator.pendingGuestMigrationPrompt.value)
        coordinator.signOut()
        assertNull(coordinator.pendingGuestMigrationPrompt.value)

        // 5. Account switch (AUTHENTICATED -> AUTHENTICATED) and Reauth (REAUTH_REQUIRED -> AUTHENTICATED) do not prompt
        val state4 = Uri.parse(authManager.beginAuthUrl()).getQueryParameter("state")!!
        assertTrue(coordinator.handleAuthCallback(Uri.parse("fun.yunle.todo:/oauth/callback?code=c4&state=$state4")))
        assertNotNull(coordinator.pendingGuestMigrationPrompt.value)
        coordinator.dismissGuestMigrationPrompt()
        assertNull(coordinator.pendingGuestMigrationPrompt.value)

        currentSubject = "uid-android-2"
        val switchState = Uri.parse(authManager.beginAuthUrl(switchAccount = true)).getQueryParameter("state")!!
        assertTrue(coordinator.handleAuthCallback(Uri.parse("fun.yunle.todo:/oauth/callback?code=c5&state=$switchState")))
        assertEquals("uid-android-2", repo.snapshot.value.activeUid)
        assertNull(coordinator.pendingGuestMigrationPrompt.value)
        assertTrue(repo.localGuestMigratableCount() > 0)

        authManager.markReauthRequired(
            errorMessage = "过期",
            expectedUid = authManager.snapshot.value.uid,
            expectedSessionId = authManager.snapshot.value.sessionId,
        )
        assertEquals(AuthStatus.REAUTH_REQUIRED, authManager.snapshot.value.status)
        val reauthState = Uri.parse(authManager.beginAuthUrl()).getQueryParameter("state")!!
        assertTrue(coordinator.handleAuthCallback(Uri.parse("fun.yunle.todo:/oauth/callback?code=c6&state=$reauthState")))
        assertEquals(AuthStatus.AUTHENTICATED, authManager.snapshot.value.status)
        assertNull(coordinator.pendingGuestMigrationPrompt.value)
    }

    @Test
    fun refreshReadAndWriteFailuresPreserveNewestRotatedToken() = runTest {
        var now = 1_000_000L
        val storage = InMemoryAuthSessionStorage { now }
        storage.writeSession(
            PersistedAuthSession(uid = "uid-r", sessionId = "sess-r", refreshToken = "rt-1", updatedAt = 100L),
        )
        val seenTokens = mutableListOf<String>()
        var step = 0
        val oauthClient = OAuthClient(
            connectionFactory = { url ->
                FakeHttpConnection(url) { body ->
                    body.split("&").firstOrNull { it.startsWith("refresh_token=") }?.let {
                        seenTokens.add(it.removePrefix("refresh_token="))
                    }
                    step += 1
                    if (step == 1) {
                        storage.readError = SecurityException("keystore read unavailable")
                        storage.writeError = SecurityException("keystore write unavailable")
                    } else if (step == 2) {
                        storage.writeError = SecurityException("keystore write unavailable")
                    }
                    FakeResponse(200, """{"access_token":"at-${step + 1}","refresh_token":"rt-${step + 1}","token_type":"Bearer","expires_in":300}""")
                }
            },
        )
        val manager = TodoAuthManager(storage, oauthClient, nowMs = { now }, localeProvider = { java.util.Locale.SIMPLIFIED_CHINESE })
        assertEquals("at-2", manager.getAccessToken(forceRefresh = true))
        assertEquals("at-3", manager.getAccessToken(forceRefresh = true))
        assertEquals(listOf("rt-1", "rt-2"), seenTokens)

        storage.readError = null
        storage.writeError = null
        assertEquals("at-3", manager.getAccessToken(forceRefresh = false))
        assertEquals("rt-3", storage.readSession()?.refreshToken)
    }

    @Test
    fun pendingWriteCannotResurrectAfterReauthOrSignOutAnd503PreservesSession() = runTest {
        val now = 1_000_000L
        val storage = InMemoryAuthSessionStorage { now }
        storage.writeSession(
            PersistedAuthSession(uid = "uid-p", sessionId = "sess-p", refreshToken = "rt-1", updatedAt = 100L),
        )
        var mode = "rotate"
        val oauthClient = OAuthClient(
            connectionFactory = { url ->
                FakeHttpConnection(url) {
                    when (mode) {
                        "rotate" -> FakeResponse(200, """{"access_token":"at-2","refresh_token":"rt-2","token_type":"Bearer","expires_in":300}""")
                        "503" -> FakeResponse(503, """{"error":"invalid_grant","error_description":"session not found"}""")
                        else -> FakeResponse(400, """{"error":"invalid_grant","error_description":"session not found"}""")
                    }
                }
            },
        )
        val manager = TodoAuthManager(storage, oauthClient, nowMs = { now }, localeProvider = { java.util.Locale.US })

        // HTTP 503 carrying invalid_grant must preserve authenticated session.
        mode = "503"
        val err503 = runCatching { manager.getAccessToken(forceRefresh = true) }.exceptionOrNull()
        assertTrue(err503 is OAuthTokenException && err503.status == 503)
        assertEquals(AuthStatus.AUTHENTICATED, manager.snapshot.value.status)

        // Write fails for rt-2, then session not found triggers reauth while write is still failing.
        mode = "rotate"
        storage.writeError = SecurityException("write failed")
        assertEquals("at-2", manager.getAccessToken(forceRefresh = true))

        mode = "session-not-found"
        val reauthErr = runCatching { manager.getAccessToken(forceRefresh = true) }.exceptionOrNull()
        assertTrue(reauthErr is ReauthRequiredException)
        assertFalse(reauthErr!!.message.orEmpty().lowercase().contains("session not found"))
        assertTrue(reauthErr.message.orEmpty().lowercase().contains("no longer active"))
        assertEquals(AuthStatus.REAUTH_REQUIRED, manager.snapshot.value.status)
        assertEquals(reauthErr.message, manager.snapshot.value.errorMessage)

        // Storage recovers; next call persists reauthRequired instead of resurrecting authenticated state.
        storage.writeError = null
        runCatching { manager.getAccessToken(forceRefresh = false) }
        assertTrue(storage.readSession()?.reauthRequired == true)

        // Secondary markReauthRequired without reason preserves SESSION_ENDED.
        manager.markReauthRequired(errorMessage = null, expectedUid = "uid-p", expectedSessionId = "sess-p")
        assertEquals(AuthReauthReason.SESSION_ENDED, manager.snapshot.value.reauthReason)

        // Failed signOut preserves state; successful signOut clears it.
        storage.writeError = SecurityException("delete failed")
        assertTrue(runCatching { manager.signOut() }.isFailure)
        assertEquals(AuthStatus.REAUTH_REQUIRED, manager.snapshot.value.status)

        storage.writeError = null
        manager.signOut()
        assertEquals(AuthStatus.GUEST, manager.snapshot.value.status)
        assertNull(storage.readSession())

        // Verify zh-Hans callback localization never leaks raw text.
        assertEquals(
            "此次授权已取消",
            AuthErrorMessages.callbackErrorMessage("access_denied", "User cancelled", true, java.util.Locale.SIMPLIFIED_CHINESE),
        )
        assertEquals(
            "Authorization was cancelled.",
            AuthErrorMessages.callbackErrorMessage("access_denied", "User cancelled", true, java.util.Locale.US),
        )
    }

    @Test
    fun reauthReasonMetadataRoundTripsAndClearsOnSessionChange() {
        val context = RuntimeEnvironment.getApplication()
        val ns = TodoConfig.OFFICIAL_DEPLOYMENT_ID
        val reauthSession = PersistedAuthSession(
            uid = "uid-meta",
            sessionId = "sess-meta-1",
            deploymentId = ns,
            refreshToken = "",
            reauthRequired = true,
            reauthReason = AuthReauthReason.PHONE_VERIFICATION_REQUIRED,
            updatedAt = 1_000L,
        )
        KeystoreAuthSessionStorage.persistReauthReasonMeta(context, reauthSession, ns)
        assertEquals(
            AuthReauthReason.PHONE_VERIFICATION_REQUIRED,
            KeystoreAuthSessionStorage.readReauthReasonMeta(context, ns, "uid-meta", "sess-meta-1"),
        )
        assertNull(KeystoreAuthSessionStorage.readReauthReasonMeta(context, ns, "uid-meta", "sess-other"))
        assertNull(KeystoreAuthSessionStorage.readReauthReasonMeta(context, ns, "uid-other", "sess-meta-1"))

        // Re-authenticated session or sign-out clears stored reason metadata.
        KeystoreAuthSessionStorage.persistReauthReasonMeta(
            context,
            reauthSession.copy(reauthRequired = false, reauthReason = null, refreshToken = "rt-new"),
            ns,
        )
        assertNull(KeystoreAuthSessionStorage.readReauthReasonMeta(context, ns, "uid-meta", "sess-meta-1"))

        KeystoreAuthSessionStorage.persistReauthReasonMeta(context, reauthSession, ns)
        KeystoreAuthSessionStorage.persistReauthReasonMeta(context, null, ns)
        assertNull(KeystoreAuthSessionStorage.readReauthReasonMeta(context, ns, "uid-meta", "sess-meta-1"))
    }

    @Test
    fun cancellingInitiatingOrAllWaitersStillCompletesAndPersistsRotatedRefreshToken() = runTest {
        var now = 1_000_000L
        val storage = InMemoryAuthSessionStorage { now }
        storage.writeSession(
            PersistedAuthSession(uid = "uid-det", sessionId = "sess-det", refreshToken = "rt-old", updatedAt = now),
        )
        val refreshStarted = CompletableDeferred<Unit>()
        val releaseRefresh = CompletableDeferred<Unit>()
        val oauthClient = OAuthClient(
            connectionFactory = { url ->
                FakeHttpConnection(url) {
                    refreshStarted.complete(Unit)
                    kotlinx.coroutines.runBlocking { releaseRefresh.await() }
                    FakeResponse(200, """{"access_token":"acc-new","refresh_token":"rt-rotated","token_type":"Bearer","expires_in":300}""")
                }
            },
        )
        val appScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + kotlinx.coroutines.Dispatchers.IO)
        val manager = TodoAuthManager(storage = storage, oauthClient = oauthClient, nowMs = { now }, refreshScope = appScope)

        val waiter1 = launch {
            manager.getAccessToken(forceRefresh = true, expectedUid = "uid-det", expectedSessionId = "sess-det")
        }
        refreshStarted.await()
        val waiter2 = launch {
            manager.getAccessToken(forceRefresh = true, expectedUid = "uid-det", expectedSessionId = "sess-det")
        }
        // Cancel ALL waiters while refresh is in flight.
        waiter1.cancel()
        waiter2.cancel()
        waiter1.join()
        waiter2.join()

        releaseRefresh.complete(Unit)
        // Wait for detached refresh to finish persisting.
        val deadline = System.currentTimeMillis() + 3_000L
        while (storage.readSession()?.refreshToken != "rt-rotated" && System.currentTimeMillis() < deadline) {
            Thread.sleep(10)
        }
        assertEquals("rt-rotated", storage.readSession()?.refreshToken)
        // Fresh manager reading same storage sees authenticated rotated credential.
        val restarted = TodoAuthManager(storage = storage, oauthClient = oauthClient, nowMs = { now })
        assertEquals(AuthStatus.AUTHENTICATED, restarted.snapshot.value.status)
    }

    @Test
    fun mixedReauthWaitersAndConcurrentMarkReauthPreserveRotatedTokenAndDecision() = runTest {
        var now = 1_000_000L
        val storage = InMemoryAuthSessionStorage { now }
        storage.writeSession(
            PersistedAuthSession(uid = "uid-mix", sessionId = "sess-mix", refreshToken = "rt-1", updatedAt = now),
        )
        val started1 = CompletableDeferred<Unit>()
        val release1 = CompletableDeferred<Unit>()
        val oauthClient401 = OAuthClient(
            connectionFactory = { url ->
                FakeHttpConnection(url) {
                    started1.complete(Unit)
                    kotlinx.coroutines.runBlocking { release1.await() }
                    FakeResponse(401, """{"error":"invalid_grant","error_description":"revoked"}""")
                }
            },
        )
        val appScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + kotlinx.coroutines.Dispatchers.IO)
        val manager401 = TodoAuthManager(storage = storage, oauthClient = oauthClient401, nowMs = { now }, refreshScope = appScope)

        val optionalWaiter = launch {
            runCatching { manager401.getAccessToken(forceRefresh = true, allowReauthOnFailure = false) }
        }
        started1.await()
        var syncThrewReauth = false
        val syncWaiter = launch {
            try {
                manager401.getAccessToken(forceRefresh = true, allowReauthOnFailure = true)
            } catch (_: ReauthRequiredException) {
                syncThrewReauth = true
            }
        }
        kotlinx.coroutines.delay(30)
        release1.complete(Unit)
        optionalWaiter.join()
        syncWaiter.join()
        assertTrue(syncThrewReauth)
        assertEquals(AuthStatus.REAUTH_REQUIRED, manager401.snapshot.value.status)

        // Concurrent markReauthRequired during a succeeding refresh keeps REAUTH_REQUIRED while persisting rotated token.
        val storage2 = InMemoryAuthSessionStorage { now }
        storage2.writeSession(
            PersistedAuthSession(uid = "uid-r2", sessionId = "sess-r2", refreshToken = "rt-old", updatedAt = now),
        )
        val started2 = CompletableDeferred<Unit>()
        val release2 = CompletableDeferred<Unit>()
        val oauthClientOk = OAuthClient(
            connectionFactory = { url ->
                FakeHttpConnection(url) {
                    started2.complete(Unit)
                    kotlinx.coroutines.runBlocking { release2.await() }
                    FakeResponse(200, """{"access_token":"acc-new","refresh_token":"rt-new","token_type":"Bearer","expires_in":300}""")
                }
            },
        )
        val manager2 = TodoAuthManager(storage = storage2, oauthClient = oauthClientOk, nowMs = { now }, refreshScope = appScope)
        var gotReauth = false
        val okJob = launch {
            try {
                manager2.getAccessToken(forceRefresh = true, allowReauthOnFailure = true)
            } catch (_: ReauthRequiredException) {
                gotReauth = true
            }
        }
        started2.await()
        manager2.markReauthRequired(
            errorMessage = "ended",
            reason = AuthReauthReason.SESSION_ENDED,
            expectedUid = "uid-r2",
            expectedSessionId = "sess-r2",
        )
        release2.complete(Unit)
        okJob.join()

        assertTrue(gotReauth)
        assertEquals(AuthStatus.REAUTH_REQUIRED, manager2.snapshot.value.status)
        assertEquals(AuthReauthReason.SESSION_ENDED, manager2.snapshot.value.reauthReason)
        assertEquals(true, storage2.readSession()?.reauthRequired)
        assertEquals("rt-new", storage2.readSession()?.refreshToken)

        // Sole authorized waiter cancelled before 401 still persists REAUTH_REQUIRED.
        val storage3 = InMemoryAuthSessionStorage { now }
        storage3.writeSession(
            PersistedAuthSession(uid = "uid-sole", sessionId = "sess-sole", refreshToken = "rt-sole", updatedAt = now),
        )
        val started3 = CompletableDeferred<Unit>()
        val release3 = CompletableDeferred<Unit>()
        val oauthClientSole401 = OAuthClient(
            connectionFactory = { url ->
                FakeHttpConnection(url) {
                    started3.complete(Unit)
                    kotlinx.coroutines.runBlocking { release3.await() }
                    FakeResponse(401, """{"error":"invalid_grant","error_description":"session not found"}""")
                }
            },
        )
        val manager3 = TodoAuthManager(storage = storage3, oauthClient = oauthClientSole401, nowMs = { now }, refreshScope = appScope)
        val soleWaiter = launch {
            manager3.getAccessToken(forceRefresh = true, allowReauthOnFailure = true)
        }
        started3.await()
        soleWaiter.cancel()
        soleWaiter.join()
        release3.complete(Unit)
        val deadline3 = System.currentTimeMillis() + 3_000L
        while (manager3.snapshot.value.status != AuthStatus.REAUTH_REQUIRED && System.currentTimeMillis() < deadline3) {
            Thread.sleep(10)
        }
        assertEquals(AuthStatus.REAUTH_REQUIRED, manager3.snapshot.value.status)
        assertEquals(AuthReauthReason.SESSION_ENDED, manager3.snapshot.value.reauthReason)
        assertEquals(true, storage3.readSession()?.reauthRequired)
    }

    @Test
    fun refreshRetriesTransientIoErrorsWithinBudgetAndSkipsHttpErrors() = runTest {
        val now = 1_000L
        val appScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + kotlinx.coroutines.Dispatchers.IO)

        // 1. Retries SocketTimeoutException with identical refresh_token and persists rotated token.
        val retryStorage = InMemoryAuthSessionStorage { now }
        retryStorage.writeSession(
            PersistedAuthSession(uid = "uid-retry", sessionId = "sess-retry", refreshToken = "rt-1", updatedAt = now),
        )
        val bodies = java.util.Collections.synchronizedList(mutableListOf<String>())
        var attempt = 0
        val retryClient = OAuthClient(
            connectionFactory = { url ->
                FakeThrowingHttpConnection(url) { body ->
                    bodies.add(body)
                    attempt += 1
                    if (attempt == 1) {
                        throw java.net.SocketTimeoutException("timed out")
                    }
                    FakeResponse(200, """{"access_token":"acc-2","refresh_token":"rt-2","token_type":"Bearer","expires_in":300}""")
                }
            },
            retryDelaysMs = listOf(300L, 800L),
            refreshRetryBudgetMs = 22_000L,
            nowMs = { 0L },
            retryDelay = {},
        )
        val retryManager = TodoAuthManager(storage = retryStorage, oauthClient = retryClient, nowMs = { now }, refreshScope = appScope)
        val token = retryManager.getAccessToken(forceRefresh = true)
        assertEquals("acc-2", token)
        assertEquals(2, attempt)
        assertEquals(bodies[0], bodies[1])
        assertTrue(bodies[0].contains("refresh_token=rt-1"))
        assertEquals("rt-2", retryStorage.readSession()?.refreshToken)

        // 2. Does NOT retry HTTP 400 invalid_grant or HTTP 503.
        var attempts400 = 0
        val client400 = OAuthClient(
            connectionFactory = { url ->
                FakeHttpConnection(url) {
                    attempts400 += 1
                    FakeResponse(400, """{"error":"invalid_grant","error_description":"expired"}""")
                }
            },
            retryDelay = {},
        )
        val err400 = runCatching { client400.refreshAccessToken("rt-400") }.exceptionOrNull()
        assertTrue(err400 is OAuthTokenException && err400.status == 400)
        assertEquals(1, attempts400)

        var attempts503 = 0
        val client503 = OAuthClient(
            connectionFactory = { url ->
                FakeHttpConnection(url) {
                    attempts503 += 1
                    FakeResponse(503, """{"error":"temporarily_unavailable"}""")
                }
            },
            retryDelay = {},
        )
        val err503 = runCatching { client503.refreshAccessToken("rt-503") }.exceptionOrNull()
        assertTrue(err503 is OAuthTokenException && err503.status == 503)
        assertEquals(1, attempts503)

        // 3. Stops retrying when elapsed time exceeds refreshRetryBudgetMs.
        var elapsedMs = 0L
        var attemptsBudget = 0
        val budgetClient = OAuthClient(
            connectionFactory = { url ->
                FakeThrowingHttpConnection(url) {
                    attemptsBudget += 1
                    elapsedMs += 20_000L
                    throw java.io.IOException("connection reset")
                }
            },
            retryDelaysMs = listOf(300L, 800L),
            refreshRetryBudgetMs = 22_000L,
            nowMs = { elapsedMs },
            retryDelay = {},
        )
        val budgetErr = runCatching { budgetClient.refreshAccessToken("rt-budget") }.exceptionOrNull()
        assertTrue(budgetErr is java.io.IOException)
        assertEquals(2, attemptsBudget)
    }

    private class FakeThrowingHttpConnection(
        url: URL,
        private val handler: (requestBody: String) -> FakeResponse,
    ) : HttpURLConnection(url) {
        private val outStream = ByteArrayOutputStream()
        private val response by lazy { handler(outStream.toString(Charsets.UTF_8.name())) }

        override fun connect() = Unit
        override fun disconnect() = Unit
        override fun usingProxy(): Boolean = false
        override fun getOutputStream(): OutputStream = outStream
        override fun getResponseCode(): Int = response.code
        override fun getInputStream(): InputStream = ByteArrayInputStream(response.body.toByteArray())
        override fun getErrorStream(): InputStream = ByteArrayInputStream(response.body.toByteArray())
        override fun getHeaderField(name: String?): String? =
            response.headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value
    }

    private class InMemoryAuthSessionStorage(
        private val nowMs: () -> Long,
    ) : AuthSessionStorage {
        private var session: PersistedAuthSession? = null
        private var pendingFlow: PendingAuthFlow? = null
        var readError: Throwable? = null
        var writeError: Throwable? = null

        override fun readSession(): PersistedAuthSession? {
            readError?.let { throw it }
            return session
        }

        override fun writeSession(session: PersistedAuthSession?) {
            writeError?.let { throw it }
            this.session = session
        }

        override fun writePendingFlow(flow: PendingAuthFlow) {
            pendingFlow = flow
        }

        override fun consumePendingFlow(state: String): PendingAuthFlow? {
            val flow = pendingFlow ?: return null
            val age = nowMs() - flow.createdAt
            if (age < 0L || age > 15 * 60 * 1000L) {
                pendingFlow = null
                return null
            }
            if (flow.state != state) return null
            pendingFlow = null
            return flow
        }

        override fun clearPendingFlow() {
            pendingFlow = null
        }
    }

    private data class FakeResponse(
        val code: Int,
        val body: String,
        val headers: Map<String, String> = emptyMap(),
    )

    private class FakeHttpConnection(
        url: URL,
        private val handler: (requestBody: String) -> FakeResponse,
    ) : HttpURLConnection(url) {
        private val outStream = ByteArrayOutputStream()
        private val response by lazy { handler(outStream.toString(Charsets.UTF_8.name())) }

        override fun connect() = Unit
        override fun disconnect() = Unit
        override fun usingProxy(): Boolean = false
        override fun getOutputStream(): OutputStream = outStream
        override fun getResponseCode(): Int = response.code
        override fun getInputStream(): InputStream = ByteArrayInputStream(response.body.toByteArray())
        override fun getErrorStream(): InputStream = ByteArrayInputStream(response.body.toByteArray())
        override fun getHeaderField(name: String?): String? =
            response.headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value
    }
}
