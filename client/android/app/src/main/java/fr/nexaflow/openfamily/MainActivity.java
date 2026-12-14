package fr.nexaflow.openfamily;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // The app's own plugins: notifications while it is closed, and the
        // system bars in the app's colours.
        registerPlugin(DeviceNotificationsPlugin.class);
        registerPlugin(AppWindowPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
