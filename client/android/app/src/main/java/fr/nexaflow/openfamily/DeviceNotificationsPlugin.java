package fr.nexaflow.openfamily;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.provider.Settings;

import androidx.core.app.NotificationManagerCompat;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.concurrent.TimeUnit;

/**
 * Notifications on the phone while the app is closed.
 *
 * A WebView has no web push, so the phone asks the family's server itself:
 * every 15 minutes or so (Android decides when, to spare the battery) a
 * background job reads the account's new notifications with a token of its
 * own and shows them. Appointment reminders are not part of it: the app
 * schedules them on the phone, to the minute (@capacitor/local-notifications).
 *
 * The web side (src/lib/deviceNotifications.ts) asks the server for the token
 * and hands it here with the server's address. Nothing goes through a third
 * party: no Google service, no relay.
 */
@CapacitorPlugin(name = "DeviceNotifications")
public class DeviceNotificationsPlugin extends Plugin {

    static final String PREFS = "openfamily.deviceNotifications";
    static final String KEY_SERVER = "serverUrl";
    static final String KEY_TOKEN = "token";
    static final String KEY_DEVICE = "deviceId";
    static final String KEY_ACCOUNT = "accountId";
    static final String CHANNEL_ID = "openfamily";
    static final String PERIODIC_WORK = "openfamily.notifications.periodic";
    static final String ONCE_WORK = "openfamily.notifications.once";

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** What the phone is set up with, so the web side knows whether to register. */
    @PluginMethod
    public void status(PluginCall call) {
        SharedPreferences p = prefs(getContext());
        JSObject result = new JSObject();
        result.put("serverUrl", p.getString(KEY_SERVER, null));
        result.put("deviceId", p.getString(KEY_DEVICE, null));
        result.put("accountId", p.getString(KEY_ACCOUNT, null));
        result.put("enabled", NotificationManagerCompat.from(getContext()).areNotificationsEnabled());
        call.resolve(result);
    }

    /** Keeps the server, the token and the channel's name, then starts checking. */
    @PluginMethod
    public void start(PluginCall call) {
        String serverUrl = call.getString("serverUrl");
        String token = call.getString("token");
        if (serverUrl == null || serverUrl.isEmpty() || token == null || token.isEmpty()) {
            call.reject("serverUrl and token are required");
            return;
        }
        Context context = getContext();
        prefs(context).edit()
            .putString(KEY_SERVER, serverUrl)
            .putString(KEY_TOKEN, token)
            .putString(KEY_DEVICE, call.getString("deviceId"))
            .putString(KEY_ACCOUNT, call.getString("accountId"))
            .apply();
        createChannel(context, call.getString("channelName", "OpenFamily"), call.getString("channelDescription", ""));
        schedule(context);
        checkSoon(context);
        call.resolve();
    }

    /** The channel's name follows the app's language: called again when it changes. */
    @PluginMethod
    public void setChannel(PluginCall call) {
        createChannel(getContext(), call.getString("channelName", "OpenFamily"), call.getString("channelDescription", ""));
        call.resolve();
    }

    /** Signing out: stop checking and forget the token. Answers the device id, for the server. */
    @PluginMethod
    public void stop(PluginCall call) {
        Context context = getContext();
        JSObject result = new JSObject();
        result.put("deviceId", prefs(context).getString(KEY_DEVICE, null));
        forget(context);
        call.resolve(result);
    }

    /** A check now, when the app goes to the background for instance. */
    @PluginMethod
    public void checkNow(PluginCall call) {
        if (prefs(getContext()).getString(KEY_TOKEN, null) != null) checkSoon(getContext());
        call.resolve();
    }

    /** Android's screen for this app's notifications, once they were refused. */
    @PluginMethod
    public void openSettings(PluginCall call) {
        Context context = getContext();
        Intent intent;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, context.getPackageName());
        } else {
            intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                .setData(android.net.Uri.parse("package:" + context.getPackageName()));
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(intent);
        call.resolve();
    }

    static void forget(Context context) {
        WorkManager.getInstance(context).cancelUniqueWork(PERIODIC_WORK);
        WorkManager.getInstance(context).cancelUniqueWork(ONCE_WORK);
        prefs(context).edit().clear().apply();
    }

    static void createChannel(Context context, String name, String description) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL_ID, name, NotificationManager.IMPORTANCE_DEFAULT);
        if (description != null && !description.isEmpty()) channel.setDescription(description);
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager != null) manager.createNotificationChannel(channel);
    }

    private static Constraints online() {
        return new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build();
    }

    static void schedule(Context context) {
        PeriodicWorkRequest request = new PeriodicWorkRequest.Builder(NotificationCheckWorker.class, 15, TimeUnit.MINUTES)
            .setConstraints(online())
            .build();
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(PERIODIC_WORK, ExistingPeriodicWorkPolicy.UPDATE, request);
    }

    static void checkSoon(Context context) {
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(NotificationCheckWorker.class)
            .setConstraints(online())
            .build();
        WorkManager.getInstance(context).enqueueUniqueWork(ONCE_WORK, ExistingWorkPolicy.REPLACE, request);
    }
}
