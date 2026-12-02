package net.novasmp.menu.mixin;

import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.novasmp.menu.NovaMenuFabric;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.ModifyVariable;

/**
 * Fabric no tiene un evento de «se va a abrir una pantalla» como Forge: se
 * cambia aquí, al principio de Minecraft.setScreen, la pantalla bloqueada
 * por el menú principal.
 */
@Mixin(Minecraft.class)
public abstract class MinecraftMixin {
    @ModifyVariable(method = "setScreen", at = @At("HEAD"), argsOnly = true)
    private Screen novamenu$redirect(Screen screen) {
        return NovaMenuFabric.isBlocked(screen) ? new TitleScreen() : screen;
    }
}
