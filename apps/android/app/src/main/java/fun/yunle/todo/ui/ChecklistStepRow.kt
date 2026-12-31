package `fun`.yunle.todo.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.R

@Composable
internal fun ChecklistStepRow(
    displayName: String,
    isChecked: Boolean,
    rowModifier: Modifier,
    inputTestTag: String,
    deleteIconRes: Int,
    deleteContentDescription: String,
    onToggle: () -> Unit,
    onValueChange: (String) -> Unit,
    onCommit: () -> Unit,
    onRemove: () -> Unit,
) {
    val focusManager = LocalFocusManager.current
    var isFocused by remember { mutableStateOf(false) }
    var hadFocus by remember { mutableStateOf(false) }
    var committedForFocusSession by remember { mutableStateOf(false) }

    Row(
        modifier = rowModifier.fillMaxWidth(),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        IconButton(
            onClick = onToggle,
            modifier = Modifier.size(34.dp),
        ) {
            Icon(
                painter = painterResource(
                    if (isChecked) {
                        R.drawable.ic_checkbox_checked
                    } else {
                        R.drawable.ic_checkbox_unchecked
                    },
                ),
                contentDescription = if (isChecked) "取消步骤完成" else "完成步骤",
                tint = Color.Unspecified,
                modifier = Modifier.size(18.dp),
            )
        }
        BasicTextField(
            value = displayName,
            onValueChange = onValueChange,
            textStyle = MaterialTheme.typography.bodyMedium.copy(
                color = if (isChecked && !isFocused) {
                    MaterialTheme.colorScheme.onSurfaceVariant
                } else {
                    MaterialTheme.colorScheme.onSurface
                },
                textDecoration = if (isChecked && !isFocused) {
                    TextDecoration.LineThrough
                } else {
                    TextDecoration.None
                },
            ),
            cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
            singleLine = false,
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
            keyboardActions = KeyboardActions(
                onDone = {
                    committedForFocusSession = true
                    onCommit()
                    focusManager.clearFocus()
                },
            ),
            modifier = Modifier
                .weight(1f)
                .padding(top = 7.dp, bottom = 7.dp)
                .testTag(inputTestTag)
                .onFocusChanged { focusState ->
                    isFocused = focusState.isFocused
                    if (focusState.isFocused) {
                        committedForFocusSession = false
                    } else if (hadFocus && !committedForFocusSession) {
                        committedForFocusSession = true
                        onCommit()
                    }
                    hadFocus = focusState.isFocused
                },
        )
        if (!isFocused) {
            IconButton(
                onClick = onRemove,
                modifier = Modifier.size(34.dp),
            ) {
                Icon(
                    painter = painterResource(deleteIconRes),
                    contentDescription = deleteContentDescription,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(16.dp),
                )
            }
        }
    }
}
