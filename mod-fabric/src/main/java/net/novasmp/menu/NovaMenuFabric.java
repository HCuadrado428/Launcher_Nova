package net.novasmp.menu;

import com.mojang.realmsclient.RealmsMainScreen;
import java.util.List;
import net.fabricmc.api.ClientModInitializer;
import net.fabricmc.fabric.api.client.screen.v1.ScreenEvents;
import net.fabricmc.fabric.api.client.screen.v1.Screens;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.AbstractWidget;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.screens.ConnectScreen;
import net.minecraft.client.gui.screens.OptionsScreen;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.client.gui.screens.multiplayer.JoinMultiplayerScreen;
import net.minecraft.client.gui.screens.worldselection.SelectWorldScreen;
import net.minecraft.client.multiplayer.ServerData;
import net.minecraft.client.multiplayer.resolver.ServerAddress;
import net.minecraft.network.chat.Component;

/**
 * Versión de Fabric del mod del menú (la de Forge está en mod/). Deja el
 * menú principal con tres botones: «Entrar al servidor», Opciones y Salir, y
 * si algo intenta abrir Un jugador, Multijugador o Realms se vuelve al menú.
 *
 * El launcher puede pasar estas propiedades de Java:
 *   -Dnova.menuLibre=true          deja el menú normal de Minecraft
 *   -Dnova.server=ip:puerto        dirección del servidor
 *   -Dnova.serverName=NOVA 3       nombre que sale en el botón
 */
public final class NovaMenuFabric implements ClientModInitializer {
    static final boolean MENU_LIBRE = Boolean.getBoolean("nova.menuLibre");
    private static final String SERVER = System.getProperty("nova.server", "xray.dathost.net:17487");
    private static final String SERVER_NAME = System.getProperty("nova.serverName", "");

    @Override
    public void onInitializeClient() {
        if (MENU_LIBRE) {
            return;
        }
        ScreenEvents.AFTER_INIT.register((minecraft, screen, width, height) -> {
            if (screen instanceof TitleScreen) {
                lockTitleScreen(minecraft, screen);
            }
        });
    }

    // Pantallas que no se dejan abrir con el menú cerrado (las usa el mixin).
    public static boolean isBlocked(Screen screen) {
        return !MENU_LIBRE
                && (screen instanceof JoinMultiplayerScreen
                        || screen instanceof SelectWorldScreen
                        || screen instanceof RealmsMainScreen);
    }

    private static void lockTitleScreen(Minecraft minecraft, Screen screen) {
        List<AbstractWidget> buttons = Screens.getButtons(screen);
        // Se ocultan y se sacan de la pantalla los botones que hubiera
        // (también los que añadan otros mods), sin quitarlos de la lista.
        for (AbstractWidget widget : buttons) {
            widget.visible = false;
            widget.active = false;
            widget.setPosition(-10000, -10000);
        }
        int x = screen.width / 2 - 100;
        int y = screen.height / 4 + 48;
        Component join = SERVER_NAME.isBlank()
                ? Component.literal("Entrar al servidor")
                : Component.literal("Entrar al " + SERVER_NAME);
        buttons.add(Button.builder(join, button -> join(screen, minecraft)).bounds(x, y, 200, 20).build());
        buttons.add(Button.builder(Component.translatable("menu.options"),
                        button -> minecraft.setScreen(new OptionsScreen(screen, minecraft.options)))
                .bounds(x, y + 24, 200, 20)
                .build());
        buttons.add(Button.builder(Component.translatable("menu.quit"), button -> minecraft.stop())
                .bounds(x, y + 48, 200, 20)
                .build());
    }

    private static void join(Screen parent, Minecraft minecraft) {
        String name = SERVER_NAME.isBlank() ? "NOVA" : SERVER_NAME;
        ServerData server = new ServerData(name, SERVER, false);
        ConnectScreen.startConnecting(parent, minecraft, ServerAddress.parseString(SERVER), server, false);
    }
}
