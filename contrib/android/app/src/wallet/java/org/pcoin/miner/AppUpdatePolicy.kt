package org.pcoin.miner

import java.net.URLEncoder

/**
 * Pure-JVM policy and response evaluator for the central oonak.ai force-update
 * gate (`GET https://oonak.ai/api/app-version`).
 *
 * Kept free of Android framework imports so every rule -- URL/header format,
 * JSON parsing, offline fail-open, cached min_version_code anti-bypass,
 * HTTP 426 handling, and 10-minute throttling -- is verified on a plain JVM
 * with no mocked Android stubs.
 */
object AppUpdatePolicy {

    const val APP_SLUG = "pcoinwallet"
    const val PLATFORM = "android"
    const val USER_AGENT = "Oonak-PCoinWallet/1.0"
    const val DEFAULT_STORE_URL = "https://play.google.com/store/apps/details?id=am.pc.pcoinwallet"
    const val CHECK_ENDPOINT_BASE = "https://oonak.ai/api/app-version"
    const val CHECK_INTERVAL_MS = 10L * 60L * 1000L
    const val NETWORK_TIMEOUT_MS = 4_000

    data class CachedState(
        val minVersionCode: Int = 0,
        val storeUrl: String = DEFAULT_STORE_URL,
        val message: String = "",
    )

    data class Decision(
        val blocked: Boolean,
        val newCachedMinVersionCode: Int,
        val storeUrl: String,
        val message: String,
        val persistCache: Boolean,
        val fromNetwork: Boolean,
    )

    fun buildCheckUrl(
        versionCode: Int,
        versionName: String,
        previewForce: Boolean = false,
    ): String {
        val encVer = URLEncoder.encode(versionName, "UTF-8")
        val base = "$CHECK_ENDPOINT_BASE?app=$APP_SLUG&platform=$PLATFORM&vc=$versionCode&v=$encVer"
        return if (previewForce) "$base&preview_force=1" else base
    }

    fun buildRequestHeaders(versionCode: Int, versionName: String): Map<String, String> = mapOf(
        "User-Agent" to USER_AGENT,
        "X-App-Platform" to PLATFORM,
        "X-App-Version" to versionName,
        "X-App-Build" to versionCode.toString(),
        "Accept" to "application/json",
    )

    fun marketUriForPackage(packageName: String): String = "market://details?id=$packageName"

    fun sanitizeStoreUrl(raw: String?): String {
        val trimmed = raw?.trim().orEmpty()
        return if (trimmed.startsWith("https://") || trimmed.startsWith("market://")) {
            trimmed
        } else {
            DEFAULT_STORE_URL
        }
    }

    fun isThrottleElapsed(
        nowElapsedMs: Long,
        lastCheckElapsedMs: Long,
        currentlyBlocked: Boolean,
    ): Boolean {
        if (currentlyBlocked) return true
        if (lastCheckElapsedMs <= 0L) return true
        return (nowElapsedMs - lastCheckElapsedMs) >= CHECK_INTERVAL_MS
    }

    /**
     * Evaluate a hub or backend HTTP response against [installedVersionCode]
     * and the locally persisted [cached] state.
     *
     * Rules:
     *  - HTTP 426 Upgrade Required: always blocks; updates cached min_version_code
     *    only upward if the response provides one.
     *  - HTTP 200 with valid JSON: authoritative. Blocks if `force_update == true`
     *    or `min_version_code > installedVersionCode`. Persists the server's
     *    `min_version_code` (including 0, so lifting a block server-side clears
     *    the device cache).
     *  - Any network error (`httpStatus <= 0`), other non-200 HTTP status, or
     *    malformed JSON: fails open UNLESS the cached `min_version_code` already
     *    exceeds [installedVersionCode] (so Airplane Mode cannot bypass an
     *    already-received block).
     */
    fun evaluateHttpResponse(
        httpStatus: Int,
        body: String?,
        installedVersionCode: Int,
        cached: CachedState,
    ): Decision {
        val safeCachedMin = cached.minVersionCode.coerceAtLeast(0)
        val safeCachedUrl = sanitizeStoreUrl(cached.storeUrl)
        val safeCachedMsg = cached.message.trim()

        if (httpStatus == 426) {
            val fields = body?.let { parseFlatJsonObject(it) }
            val parsedMin = fields?.intField("min_version_code")?.coerceAtLeast(0) ?: 0
            val nextMin = maxOf(parsedMin, safeCachedMin)
            val url = pickStoreUrl(fields, safeCachedUrl)
            val msg = fields?.stringField("message")?.trim()?.takeIf { it.isNotEmpty() } ?: safeCachedMsg
            return Decision(
                blocked = true,
                newCachedMinVersionCode = nextMin,
                storeUrl = url,
                message = msg,
                persistCache = parsedMin > safeCachedMin || url != safeCachedUrl || msg != safeCachedMsg,
                fromNetwork = true,
            )
        }

        if (httpStatus == 200 && !body.isNullOrBlank()) {
            val fields = parseFlatJsonObject(body)
            if (fields != null) {
                val forceUpdate = fields.boolField("force_update") ?: false
                val serverMinVc = fields.intField("min_version_code")?.coerceAtLeast(0) ?: 0
                val url = pickStoreUrl(fields, DEFAULT_STORE_URL)
                val msg = fields.stringField("message")?.trim().orEmpty()
                val blocked = forceUpdate || (serverMinVc > installedVersionCode)
                return Decision(
                    blocked = blocked,
                    newCachedMinVersionCode = serverMinVc,
                    storeUrl = url,
                    message = msg,
                    persistCache = true,
                    fromNetwork = true,
                )
            }
        }

        // Network failure, timeout, non-200/426, or unparseable body:
        // fail-open except when a previously received min_version_code blocks this build.
        return Decision(
            blocked = safeCachedMin > installedVersionCode,
            newCachedMinVersionCode = safeCachedMin,
            storeUrl = safeCachedUrl,
            message = safeCachedMsg,
            persistCache = false,
            fromNetwork = false,
        )
    }

    private fun pickStoreUrl(fields: Map<String, Any?>?, fallback: String): String {
        val candidate = fields?.stringField("android_store_url")?.takeIf { it.isNotBlank() }
            ?: fields?.stringField("store_url")?.takeIf { it.isNotBlank() }
        return if (candidate != null) sanitizeStoreUrl(candidate) else sanitizeStoreUrl(fallback)
    }

    private fun Map<String, Any?>.boolField(key: String): Boolean? = when (val v = this[key]) {
        is Boolean -> v
        is Number -> v.toInt() != 0
        is String -> when (v.trim().lowercase()) {
            "true", "1" -> true
            "false", "0" -> false
            else -> null
        }
        else -> null
    }

    private fun Map<String, Any?>.intField(key: String): Int? = when (val v = this[key]) {
        is Number -> v.toInt()
        is String -> v.trim().toIntOrNull()
        else -> null
    }

    private fun Map<String, Any?>.stringField(key: String): String? = this[key] as? String

    /**
     * Minimal, zero-dependency RFC 8259 JSON object parser returning top-level
     * key/value pairs (nested objects and arrays are validated and skipped).
     * Returns null if [raw] is not a syntactically valid JSON object.
     */
    internal fun parseFlatJsonObject(raw: String): Map<String, Any?>? {
        val p = JsonParser(raw)
        val obj = p.parseTopLevelObject() ?: return null
        p.skipWhitespace()
        return if (p.eof()) obj else null
    }

    private class JsonParser(private val s: String) {
        private var pos = 0

        fun eof(): Boolean = pos >= s.length

        fun skipWhitespace() {
            while (pos < s.length && s[pos] in " \t\r\n") pos++
        }

        fun parseTopLevelObject(): Map<String, Any?>? {
            skipWhitespace()
            if (eof() || s[pos] != '{') return null
            pos++
            val result = LinkedHashMap<String, Any?>()
            skipWhitespace()
            if (!eof() && s[pos] == '}') {
                pos++
                return result
            }
            while (true) {
                skipWhitespace()
                val key = parseString() ?: return null
                skipWhitespace()
                if (eof() || s[pos] != ':') return null
                pos++
                skipWhitespace()
                val value = parseValue() ?: if (lastWasNull) null else return null
                result[key] = value
                skipWhitespace()
                if (eof()) return null
                when (s[pos]) {
                    ',' -> pos++
                    '}' -> {
                        pos++
                        return result
                    }
                    else -> return null
                }
            }
        }

        private var lastWasNull = false

        private fun parseValue(): Any? {
            lastWasNull = false
            skipWhitespace()
            if (eof()) return null
            return when (s[pos]) {
                '"' -> parseString()
                '{' -> if (skipObject()) Unit else null
                '[' -> if (skipArray()) Unit else null
                't' -> if (consumeLiteral("true")) true else null
                'f' -> if (consumeLiteral("false")) false else null
                'n' -> if (consumeLiteral("null")) {
                    lastWasNull = true
                    null
                } else {
                    null
                }
                '-', in '0'..'9' -> parseNumber()
                else -> null
            }
        }

        private fun consumeLiteral(lit: String): Boolean {
            if (!s.startsWith(lit, pos)) return false
            pos += lit.length
            return true
        }

        private fun parseString(): String? {
            if (eof() || s[pos] != '"') return null
            pos++
            val sb = StringBuilder()
            while (pos < s.length) {
                val c = s[pos++]
                when (c) {
                    '"' -> return sb.toString()
                    '\\' -> {
                        if (pos >= s.length) return null
                        when (val esc = s[pos++]) {
                            '"' -> sb.append('"')
                            '\\' -> sb.append('\\')
                            '/' -> sb.append('/')
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000C')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'u' -> {
                                if (pos + 4 > s.length) return null
                                val code = s.substring(pos, pos + 4).toIntOrNull(16) ?: return null
                                sb.append(code.toChar())
                                pos += 4
                            }
                            else -> return null
                        }
                    }
                    else -> {
                        if (c.code < 0x20) return null
                        sb.append(c)
                    }
                }
            }
            return null
        }

        private fun parseNumber(): Number? {
            val start = pos
            if (s[pos] == '-') pos++
            if (eof()) return null
            if (s[pos] == '0') {
                pos++
            } else if (s[pos] in '1'..'9') {
                while (pos < s.length && s[pos] in '0'..'9') pos++
            } else {
                return null
            }
            var isFloat = false
            if (pos < s.length && s[pos] == '.') {
                isFloat = true
                pos++
                if (eof() || s[pos] !in '0'..'9') return null
                while (pos < s.length && s[pos] in '0'..'9') pos++
            }
            if (pos < s.length && (s[pos] == 'e' || s[pos] == 'E')) {
                isFloat = true
                pos++
                if (pos < s.length && (s[pos] == '+' || s[pos] == '-')) pos++
                if (eof() || s[pos] !in '0'..'9') return null
                while (pos < s.length && s[pos] in '0'..'9') pos++
            }
            val token = s.substring(start, pos)
            return if (isFloat) token.toDoubleOrNull() else token.toLongOrNull()
        }

        private fun skipObject(): Boolean {
            if (eof() || s[pos] != '{') return false
            pos++
            skipWhitespace()
            if (!eof() && s[pos] == '}') {
                pos++
                return true
            }
            while (true) {
                skipWhitespace()
                if (parseString() == null) return false
                skipWhitespace()
                if (eof() || s[pos] != ':') return false
                pos++
                if (parseValue() == null && !lastWasNull) return false
                skipWhitespace()
                if (eof()) return false
                when (s[pos]) {
                    ',' -> pos++
                    '}' -> {
                        pos++
                        return true
                    }
                    else -> return false
                }
            }
        }

        private fun skipArray(): Boolean {
            if (eof() || s[pos] != '[') return false
            pos++
            skipWhitespace()
            if (!eof() && s[pos] == ']') {
                pos++
                return true
            }
            while (true) {
                if (parseValue() == null && !lastWasNull) return false
                skipWhitespace()
                if (eof()) return false
                when (s[pos]) {
                    ',' -> pos++
                    ']' -> {
                        pos++
                        return true
                    }
                    else -> return false
                }
            }
        }
    }
}
