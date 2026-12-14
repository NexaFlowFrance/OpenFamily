package fr.nexaflow.openfamily;

import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Build;
import android.view.Window;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * The status bar and the navigation bar in the app's colours.
 *
 * The page sits between the two bars, and what shows behind them is the
 * window's own background: this paints it with the page's background and
 * picks dark or light icons to go with it. Capacitor's SystemBars puts its
 * default colour back on some changes (rotation, dark mode of the phone), so
 * the colours are applied again after it.
 *
 * It also reads the phone's own colours (Material You, Android 12 and later),
 * which the app can take as its accent.
 */
@CapacitorPlugin(name = "AppWindow")
public class AppWindowPlugin extends Plugin {

    private Integer background = null;
    private boolean dark = false;

    @PluginMethod
    public void setColors(PluginCall call) {
        String color = call.getString("background");
        Integer parsed = null;
        try {
            if (color != null) parsed = Color.parseColor(color);
        } catch (IllegalArgumentException e) {
            call.reject("background must be a colour such as #F7F2E9");
            return;
        }
        final Integer next = parsed;
        final boolean nextDark = Boolean.TRUE.equals(call.getBoolean("dark", false));
        getBridge().executeOnMainThread(() -> {
            background = next;
            dark = nextDark;
            apply();
            call.resolve();
        });
    }

    /**
     * The phone's accent in the tones the app uses, for its light and its dark
     * theme, or available: false before Android 12.
     */
    @PluginMethod
    public void phoneColors(PluginCall call) {
        JSObject result = new JSObject();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            result.put("available", false);
            call.resolve(result);
            return;
        }
        Context context = getContext();
        JSObject tones = new JSObject();
        int[][] palette = {
            { 0, android.R.color.system_accent1_0 },
            { 100, android.R.color.system_accent1_100 },
            { 200, android.R.color.system_accent1_200 },
            { 300, android.R.color.system_accent1_300 },
            { 400, android.R.color.system_accent1_400 },
            { 600, android.R.color.system_accent1_600 },
            { 700, android.R.color.system_accent1_700 },
            { 800, android.R.color.system_accent1_800 },
            { 900, android.R.color.system_accent1_900 },
        };
        for (int[] tone : palette) {
            tones.put(String.valueOf(tone[0]), String.format("#%06X", 0xFFFFFF & context.getColor(tone[1])));
        }
        result.put("available", true);
        result.put("tones", tones);
        call.resolve(result);
    }

    @Override
    protected void handleOnConfigurationChanged(Configuration newConfig) {
        super.handleOnConfigurationChanged(newConfig);
        // After SystemBars has set its own colour for the change.
        getBridge().executeOnMainThread(this::apply);
    }

    private void apply() {
        if (background == null || getActivity() == null) return;
        Window window = getActivity().getWindow();
        window.getDecorView().setBackgroundColor(background);
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, window.getDecorView());
        controller.setAppearanceLightStatusBars(!dark);
        controller.setAppearanceLightNavigationBars(!dark);
    }
}
