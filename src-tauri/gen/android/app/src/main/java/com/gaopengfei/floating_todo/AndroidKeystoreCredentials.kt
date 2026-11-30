package com.gaopengfei.floating_todo

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import java.security.KeyStore
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Hardware/KeyStore-backed credential storage for Android (API 24+) with zero extra Gradle deps.
 * Encrypts secrets using AES-256-GCM under a non-exportable AndroidKeyStore key and stores
 * ciphertext in private SharedPreferences.
 */
internal object AndroidKeystoreCredentials {
  private const val TAG = "FloatingTodoCreds"
  private const val ANDROID_KEYSTORE = "AndroidKeyStore"
  private const val KEY_ALIAS = "com.gaopengfei.floating_todo.credentials.v1"
  private const val PREFS_NAME = "floating_todo_secure_creds"
  private const val TRANSFORMATION = "AES/GCM/NoPadding"
  private const val PREFIX = "v1:"
  private const val GCM_IV_BYTES = 12
  private const val GCM_TAG_BITS = 128

  @Synchronized
  fun get(context: Context, service: String, account: String): String? {
    return try {
      val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      val encoded = prefs.getString(prefKey(service, account), null) ?: return null
      if (!encoded.startsWith(PREFIX)) return null
      val blob = Base64.decode(encoded.removePrefix(PREFIX), Base64.NO_WRAP)
      if (blob.size <= GCM_IV_BYTES) return null
      val iv = blob.copyOfRange(0, GCM_IV_BYTES)
      val ciphertext = blob.copyOfRange(GCM_IV_BYTES, blob.size)
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
      String(cipher.doFinal(ciphertext), Charsets.UTF_8)
    } catch (t: Throwable) {
      Log.w(TAG, "credentialGet failed", t)
      null
    }
  }

  @Synchronized
  fun set(context: Context, service: String, account: String, secret: String): Boolean {
    return try {
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
      val iv = cipher.iv
      val ciphertext = cipher.doFinal(secret.toByteArray(Charsets.UTF_8))
      val blob = ByteArray(iv.size + ciphertext.size)
      System.arraycopy(iv, 0, blob, 0, iv.size)
      System.arraycopy(ciphertext, 0, blob, iv.size, ciphertext.size)
      val encoded = PREFIX + Base64.encodeToString(blob, Base64.NO_WRAP)
      val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      prefs.edit().putString(prefKey(service, account), encoded).commit()
    } catch (t: Throwable) {
      Log.e(TAG, "credentialSet failed", t)
      false
    }
  }

  @Synchronized
  fun delete(context: Context, service: String, account: String): Boolean {
    return try {
      val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      prefs.edit().remove(prefKey(service, account)).commit()
    } catch (t: Throwable) {
      Log.e(TAG, "credentialDelete failed", t)
      false
    }
  }

  private fun getOrCreateKey(): SecretKey {
    val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
    val existing = keyStore.getKey(KEY_ALIAS, null) as? SecretKey
    if (existing != null) return existing

    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
    val spec = KeyGenParameterSpec.Builder(
      KEY_ALIAS,
      KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
    )
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .build()
    generator.init(spec)
    return generator.generateKey()
  }

  private fun prefKey(service: String, account: String): String {
    val digest = MessageDigest.getInstance("SHA-256")
      .digest("$service\u0000$account".toByteArray(Charsets.UTF_8))
    val sb = StringBuilder(digest.size * 2)
    for (b in digest) {
      sb.append(String.format("%02x", b))
    }
    return sb.toString()
  }
}
