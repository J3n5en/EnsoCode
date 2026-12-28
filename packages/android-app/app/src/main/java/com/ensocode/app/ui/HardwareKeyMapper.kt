package com.ensocode.app.ui

import android.view.KeyEvent

data class DomKeyDescriptor(
    val code: String,
    val key: String,
)

/**
 * Translates Android hardware KeyEvents to W3C DOM `code`/`key` descriptors for Remote Screen.
 */
object HardwareKeyMapper {
    fun shouldInterceptForRemoteScreen(
        keyCode: Int,
        ctrl: Boolean,
        alt: Boolean,
        meta: Boolean,
    ): Boolean {
        if (keyCode == KeyEvent.KEYCODE_ESCAPE) return true
        if (keyCode in KeyEvent.KEYCODE_F1..KeyEvent.KEYCODE_F12) return true
        if (keyCode == KeyEvent.KEYCODE_TAB) return true
        if (keyCode == KeyEvent.KEYCODE_META_LEFT || keyCode == KeyEvent.KEYCODE_META_RIGHT) return true
        if (ctrl || alt || meta) {
            return mapKeyCode(keyCode, false, 0) != null
        }
        return false
    }

    fun mapKeyCode(keyCode: Int, shift: Boolean, unicodeChar: Int): DomKeyDescriptor? {
        when (keyCode) {
            KeyEvent.KEYCODE_ESCAPE -> return DomKeyDescriptor("Escape", "Escape")
            KeyEvent.KEYCODE_TAB -> return DomKeyDescriptor("Tab", "Tab")
            KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> return DomKeyDescriptor("Enter", "Enter")
            KeyEvent.KEYCODE_DEL -> return DomKeyDescriptor("Backspace", "Backspace")
            KeyEvent.KEYCODE_FORWARD_DEL -> return DomKeyDescriptor("Delete", "Delete")
            KeyEvent.KEYCODE_INSERT -> return DomKeyDescriptor("Insert", "Insert")
            KeyEvent.KEYCODE_MOVE_HOME -> return DomKeyDescriptor("Home", "Home")
            KeyEvent.KEYCODE_MOVE_END -> return DomKeyDescriptor("End", "End")
            KeyEvent.KEYCODE_PAGE_UP -> return DomKeyDescriptor("PageUp", "PageUp")
            KeyEvent.KEYCODE_PAGE_DOWN -> return DomKeyDescriptor("PageDown", "PageDown")
            KeyEvent.KEYCODE_DPAD_UP -> return DomKeyDescriptor("ArrowUp", "ArrowUp")
            KeyEvent.KEYCODE_DPAD_DOWN -> return DomKeyDescriptor("ArrowDown", "ArrowDown")
            KeyEvent.KEYCODE_DPAD_LEFT -> return DomKeyDescriptor("ArrowLeft", "ArrowLeft")
            KeyEvent.KEYCODE_DPAD_RIGHT -> return DomKeyDescriptor("ArrowRight", "ArrowRight")
            KeyEvent.KEYCODE_SPACE -> return DomKeyDescriptor("Space", " ")
            KeyEvent.KEYCODE_CTRL_LEFT -> return DomKeyDescriptor("ControlLeft", "Control")
            KeyEvent.KEYCODE_CTRL_RIGHT -> return DomKeyDescriptor("ControlRight", "Control")
            KeyEvent.KEYCODE_ALT_LEFT -> return DomKeyDescriptor("AltLeft", "Alt")
            KeyEvent.KEYCODE_ALT_RIGHT -> return DomKeyDescriptor("AltRight", "Alt")
            KeyEvent.KEYCODE_SHIFT_LEFT -> return DomKeyDescriptor("ShiftLeft", "Shift")
            KeyEvent.KEYCODE_SHIFT_RIGHT -> return DomKeyDescriptor("ShiftRight", "Shift")
            KeyEvent.KEYCODE_META_LEFT -> return DomKeyDescriptor("MetaLeft", "Meta")
            KeyEvent.KEYCODE_META_RIGHT -> return DomKeyDescriptor("MetaRight", "Meta")
            KeyEvent.KEYCODE_MINUS -> return DomKeyDescriptor("Minus", if (shift) "_" else "-")
            KeyEvent.KEYCODE_EQUALS -> return DomKeyDescriptor("Equal", if (shift) "+" else "=")
            KeyEvent.KEYCODE_LEFT_BRACKET -> return DomKeyDescriptor("BracketLeft", if (shift) "{" else "[")
            KeyEvent.KEYCODE_RIGHT_BRACKET -> return DomKeyDescriptor("BracketRight", if (shift) "}" else "]")
            KeyEvent.KEYCODE_BACKSLASH -> return DomKeyDescriptor("Backslash", if (shift) "|" else "\\")
            KeyEvent.KEYCODE_SEMICOLON -> return DomKeyDescriptor("Semicolon", if (shift) ":" else ";")
            KeyEvent.KEYCODE_APOSTROPHE -> return DomKeyDescriptor("Quote", if (shift) "\"" else "'")
            KeyEvent.KEYCODE_GRAVE -> return DomKeyDescriptor("Backquote", if (shift) "~" else "`")
            KeyEvent.KEYCODE_COMMA -> return DomKeyDescriptor("Comma", if (shift) "<" else ",")
            KeyEvent.KEYCODE_PERIOD -> return DomKeyDescriptor("Period", if (shift) ">" else ".")
            KeyEvent.KEYCODE_SLASH -> return DomKeyDescriptor("Slash", if (shift) "?" else "/")
        }

        if (keyCode in KeyEvent.KEYCODE_F1..KeyEvent.KEYCODE_F12) {
            val n = keyCode - KeyEvent.KEYCODE_F1 + 1
            return DomKeyDescriptor("F$n", "F$n")
        }

        if (keyCode in KeyEvent.KEYCODE_A..KeyEvent.KEYCODE_Z) {
            val upper = ('A'.code + (keyCode - KeyEvent.KEYCODE_A)).toChar()
            val key = if (shift) upper.toString() else upper.lowercaseChar().toString()
            return DomKeyDescriptor("Key$upper", key)
        }

        if (keyCode in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9) {
            val digit = keyCode - KeyEvent.KEYCODE_0
            val shifted = ")!@#$%^&*("[digit].toString()
            return DomKeyDescriptor("Digit$digit", if (shift) shifted else digit.toString())
        }

        if (unicodeChar > 0 && !Character.isISOControl(unicodeChar)) {
            val ch = unicodeChar.toChar().toString()
            return DomKeyDescriptor("Unidentified", ch)
        }

        return null
    }
}
