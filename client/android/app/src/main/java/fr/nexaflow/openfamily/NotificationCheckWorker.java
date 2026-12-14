package fr.nexaflow.openfamily;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * One background check: asks the server what is new for this account and
 * shows each notification. The server keeps track of what it has handed out,
 * so a notification is shown once whatever the timing of the checks.
 */
public class NotificationCheckWorker extends Worker {

    private static final String TAG = "OpenFamilyNotifications";
    private static final int TIMEOUT_MS = 15_000;

    public NotificationCheckWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    @NonNull
    @Override
    public Result doWork() {
        Context context = getApplicationContext();
        SharedPreferences prefs = DeviceNotificationsPlugin.prefs(context);
        String serverUrl = prefs.getString(DeviceNotificationsPlugin.KEY_SERVER, null);
        String token = prefs.getString(DeviceNotificationsPlugin.KEY_TOKEN, null);
        if (serverUrl == null || token == null) return Result.success();

        // Notifications turned off for the app: leave them on the server, unread,
        // rather than take them and show nothing.
        NotificationManagerCompat manager = NotificationManagerCompat.from(context);
        if (!manager.areNotificationsEnabled()) return Result.success();

        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(serverUrl + "/api/notifications/device-feed").openConnection();
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setRequestProperty("Accept", "application/json");
            int status = connection.getResponseCode();
            if (status == 401) {
                // Signed out everywhere, or this phone was removed: stop asking.
                DeviceNotificationsPlugin.forget(context);
                return Result.success();
            }
            if (status != 200) return Result.success();

            JSONArray items = new JSONObject(read(connection.getInputStream())).optJSONArray("data");
            if (items == null) return Result.success();
            for (int i = 0; i < items.length(); i++) {
                show(context, manager, items.getJSONObject(i));
            }
        } catch (Exception e) {
            // Offline, server down: the next check will try again.
            Log.d(TAG, "check failed: " + e.getMessage());
        } finally {
            if (connection != null) connection.disconnect();
        }
        return Result.success();
    }

    private static void show(Context context, NotificationManagerCompat manager, JSONObject item) {
        String id = item.optString("id");
        String title = item.optString("title");
        String message = item.optString("message");
        String path = item.optString("url", "/");
        if (!path.startsWith("/")) path = "/";

        // Opens the app on the right page and marks the notification read
        // (src/lib/deepLinks.ts).
        Intent open = new Intent(Intent.ACTION_VIEW,
            Uri.parse("openfamily://notification/" + Uri.encode(id) + "?to=" + Uri.encode(path)))
            .setClass(context, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent tap = PendingIntent.getActivity(context, id.hashCode(), open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, DeviceNotificationsPlugin.CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_openfamily)
            .setColor(0xFFDC4A60)
            .setContentTitle(title)
            .setContentText(message)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(message))
            .setContentIntent(tap)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT);
        try {
            manager.notify(id.hashCode(), builder.build());
        } catch (SecurityException e) {
            // The permission was withdrawn between the check and now.
            Log.d(TAG, "not allowed to notify");
        }
    }

    private static String read(InputStream stream) throws java.io.IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int n;
        while ((n = stream.read(buffer)) != -1) out.write(buffer, 0, n);
        stream.close();
        return out.toString(StandardCharsets.UTF_8.name());
    }
}
