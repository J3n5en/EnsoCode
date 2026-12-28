package com.ensocode.app.ui

import android.view.KeyEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HardwareKeyMapperTest {

    @Test
    fun interceptsSpecialAndModifierKeysForRemoteScreen() {
        assertTrue(HardwareKeyMapper.shouldInterceptForRemoteScreen(KeyEvent.KEYCODE_ESCAPE, false, false, false))
        assertTrue(HardwareKeyMapper.shouldInterceptForRemoteScreen(KeyEvent.KEYCODE_F5, false, false, false))
        assertTrue(HardwareKeyMapper.shouldInterceptForRemoteScreen(KeyEvent.KEYCODE_TAB, false, false, false))
        assertTrue(HardwareKeyMapper.shouldInterceptForRemoteScreen(KeyEvent.KEYCODE_C, true, false, false))
        assertFalse(HardwareKeyMapper.shouldInterceptForRemoteScreen(KeyEvent.KEYCODE_A, false, false, false))
    }

    @Test
    fun mapsKeyCodesToDomDescriptors() {
        assertEquals(DomKeyDescriptor("Escape", "Escape"), HardwareKeyMapper.mapKeyCode(KeyEvent.KEYCODE_ESCAPE, false, 0))
        assertEquals(DomKeyDescriptor("F12", "F12"), HardwareKeyMapper.mapKeyCode(KeyEvent.KEYCODE_F12, false, 0))
        assertEquals(DomKeyDescriptor("KeyC", "c"), HardwareKeyMapper.mapKeyCode(KeyEvent.KEYCODE_C, false, 0))
        assertEquals(DomKeyDescriptor("KeyC", "C"), HardwareKeyMapper.mapKeyCode(KeyEvent.KEYCODE_C, true, 0))
        assertEquals(DomKeyDescriptor("Digit1", "!"), HardwareKeyMapper.mapKeyCode(KeyEvent.KEYCODE_1, true, 0))
    }
}
