# Circe — app icon pack v1.0

Approved design: luminous crescent C, Circe's profile and golden laurel, illuminated home. No star, Greek key border or lower orbital swoosh. All raster art derives from the approved image rather than a new illustration.

## Start here

- `Master/Circe_Approved_Original.png`: exact approved source, 1254 × 1254.
- `Master/Circe_Approved_1024.png`: full square, opaque, faithfully resized.
- `Master/Circe_Transparent_Glass_Tile_1024.png`: RGBA artwork with transparent exterior corners; useful for splash/branding, not the primary iOS app icon.
- `Master/Circe_Transparent_Emblem_1024.png`: RGBA foreground without the outer glass frame.
- `Master/Circe_Full_Bleed_1024.png`: reconstructed full-bleed design without the pre-drawn glass frame.

## Android (Kotlin/Compose or any standard Android app)

1. Merge `Android/res/` into the application's `app/src/main/res/`. Replace old launcher assets of these names (including any conflicting .webp files or vector XML with the same resource names) but preserve unrelated resources.
2. In the application element of `AndroidManifest.xml`, set:

```xml
android:icon="@mipmap/ic_launcher"
android:roundIcon="@mipmap/ic_launcher_round"
```

3. Build with compileSdk 33 or newer (the API 33 resource includes the monochrome layer). API 26–32 get the two-layer adaptive icon; older Android versions use the legacy PNGs. Five density buckets are supplied, with foreground/background/monochrome assets sized at 108 dp and legacy assets sized at 48 dp. Android applies its own launcher mask and may animate the layers.
4. `Android/Google_Play_512.png` is a 512 × 512, 32-bit RGBA store listing icon. It is fully opaque, with no added external shadow.
5. `Android/Adaptive_Source/` includes the high-resolution transparent foreground, background, and a simplified monochrome crescent/home mark (PNG and SVG). The themed mark intentionally omits the detailed portrait for legibility.
6. Test on circular and rounded-square launchers, with themed icons both enabled and disabled. No device build was run for this pack.

Android's adaptive icons are not Apple's native Liquid Glass; the artwork has static glass highlights.

## iOS — immediate installation

1. Copy `iOS/Assets.xcassets/AppIcon.appiconset/` into your project's existing `Assets.xcassets`. Replace the existing AppIcon set if appropriate. If the project uses a different app icon asset name, use that name consistently.
2. In Xcode, select the target, General > App Icons and Launch Screen, and set the App Icon to `AppIcon`. The supplied universal 1024 × 1024 RGB PNG has no alpha channel. It preserves the approved decorative rim and dark corners; the OS will apply its icon mask.
3. If you prefer no baked outer rim, substitute `iOS/Alternative_No_Outer_Rim_1024.png`, renaming it to `AppIcon-1024.png`.
4. Build and verify on an actual iPhone/simulator. The PNG route is a fallback, not a custom native multilayer glass icon.

## iOS — native Liquid Glass with Icon Composer (recommended final implementation)

Use Icon Composer on a Mac with a compatible Xcode version (Xcode 26 or newer).

1. Open Icon Composer via Xcode > Open Developer Tool > Icon Composer. Create an iPhone/iPad/Mac icon at 1024 × 1024.
2. Set a dark navy background (starting point #0E142F); `IconComposer/Background_Reference.png` shows the intended gradient and colour distribution. Recreate the background in Composer; it need not be a separate foreground layer.
3. Import the 1024 × 1024 transparent PNGs in `IconComposer/Layers/` at their original position and size. Stack bottom to top: 01_Crescent, 02_Circe_Profile, 03_Home. If the layered boundaries produce visible seams, use `Circe_Combined_Foreground.png` as a single group instead. Do not import both the combined and separate foregrounds.
4. Preview and tune specular highlights, refraction, opacity and appearance variants (default, dark, clear and tinted where supported). Since the artwork already contains rendered highlights, keep additional effects restrained to avoid double highlights. The supplied PNG layers have alpha transparency, but the original optical reflections and portrait shading are baked into their pixels.
5. Save as `Circe.icon` using Icon Composer, add that file to your Xcode project, and select it for the app target per Apple's instructions. Use the native icon in preference to the fallback asset when supported by the target/build configuration. Test all appearance modes and icon sizes.

This pack includes import-ready PNG layers, NOT a validated `.icon` file. Icon Composer and an iOS build environment were not available when producing this pack. The separate layers were reconstructed from a flattened image, so their edge masks and background are approximations, not original 3D or vector source geometry.

## Developer handoff

Use the supplied art without regenerating it. Preserve the large crescent, right-facing Circe, gold laurel and glowing house. Do not reintroduce the star, Greek key ring or orbit. Use the existing Android/iOS application identifiers and avoid changing unrelated project files. Do not use a transparent PNG as the primary legacy iOS icon. Do not manually add a second outer frame to adaptive or native layered assets.

## Official references

- Apple Icon Composer: https://developer.apple.com/icon-composer/
- Apple documentation: https://developer.apple.com/documentation/xcode/creating-your-app-icon-using-icon-composer
- Apple app icon guidance: https://developer.apple.com/design/human-interface-guidelines/app-icons/
- Android adaptive icon guidance: https://developer.android.com/develop/ui/compose/system/icon_design_adaptive
