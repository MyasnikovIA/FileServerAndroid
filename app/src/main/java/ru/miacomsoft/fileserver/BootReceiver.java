package ru.miacomsoft.fileserver;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

import androidx.core.content.ContextCompat;

/**
 * Автозапуск сервера после перезагрузки устройства / обновления приложения.
 * Требует разрешения RECEIVE_BOOT_COMPLETED и (на части прошивок)
 * разрешения автозапуска, которое выдаётся через настройки лаунчера.
 */
public class BootReceiver extends BroadcastReceiver {
    private static final String TAG = "BootReceiver";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String action = intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)
                && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)
                && !"android.intent.action.QUICKBOOT_POWERON".equals(action)) {
            return;
        }
        try {
            Intent service = new Intent(context, FileServerService.class);
            service.setAction(FileServerService.ACTION_START);
            ContextCompat.startForegroundService(context, service);
            Log.i(TAG, "FileServerService start requested after " + action);
        } catch (Exception e) {
            Log.e(TAG, "Boot autostart failed", e);
        }
    }
}
