// Navigation-only excerpts from didi/dimina, Apache-2.0, commit
// 387e09833214ab9a8efefcb623cdf213b26400c3. Used only as a patch-safety fixture.
import androidx.compose.material3.CenterAlignedTopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.ui.text.style.TextAlign

class DiminaActivity {
    fun NavigationContent() {
                        CenterAlignedTopAppBar(
                            title = {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    if (activePageNavigationBarLoading()) {
                                        CircularProgressIndicator(
                                            modifier = Modifier.size(16.dp),
                                            strokeWidth = 2.dp,
                                            color = navigationBarTextColor.value,
                                        )
                                    }
                                    Text(
                                        text = navigationBarTitle.value,
                                        style = TextStyle(fontSize = 20.sp, fontWeight = FontWeight.Bold, color = navigationBarTextColor.value)
                                    )
                                }
                            },
                            colors = TopAppBarDefaults.topAppBarColors(
                                containerColor = navBarBgColor
                            ),
                            navigationIcon = {
                                Row {
                                    if (!miniProgram.root || !Dimina.getInstance().shouldShowCapsule()) {
                                        IconButton(onClick = {
                                            handleUserBackPress()
                                        }) {
                                            Icon(
                                                imageVector = Icons.AutoMirrored.Filled.KeyboardArrowLeft,
                                                contentDescription = "Back",
                                                tint = navigationBarTextColor.value,
                                                modifier = Modifier.size(30.dp)
                                            )
                                        }
                                    }
                                    if (shouldShowHomeButton()) {
                                        IconButton(onClick = { navigateHome() }) {
                                            HomeIcon()
                                        }
                                    }
                                }
                            },
                            actions = {
                                Spacer(modifier = Modifier.width(MenuButtonLayout.TRAILING_OCCUPIED_WIDTH_DP.dp))
                            }
                        )
    }

    @Composable
    private fun MiniProgramCapsuleButton(
        backgroundColor: Color,
        iconColor: Color,
        onMoreClick: () -> Unit,
        onCloseClick: () -> Unit,
        modifier: Modifier = Modifier
    ) {
        val borderColor = Color(0xFFE5E5E5)
        val separatorColor = Color(0xFFE9E9E9)
        val shape = RoundedCornerShape((MenuButtonLayout.HEIGHT_DP / 2).dp)
        Box(
            modifier = modifier
                .size(width = MenuButtonLayout.WIDTH_DP.dp, height = MenuButtonLayout.HEIGHT_DP.dp)
                // Elevation shadows fill the outline and would darken translucent backgrounds.
                .shadow(if (backgroundColor.alpha == 1f) 1.dp else 0.dp, shape, clip = false)
                .clip(shape)
                .background(backgroundColor)
                .border(BorderStroke(0.5.dp, borderColor), shape)
        ) {
            Row {
                Box(modifier = Modifier.clickable(onClick = onMoreClick)) {
                    Canvas(modifier = Modifier.size(width = 20.dp, height = 10.dp)) {
                        val centerY = size.height / 2
                        val gap = 7.2.dp.toPx()
                        val centerX = size.width / 2
                        drawCircle(iconColor, 1.9.dp.toPx(), Offset(centerX - gap, centerY))
                        drawCircle(iconColor, 3.2.dp.toPx(), Offset(centerX, centerY))
                        drawCircle(iconColor, 1.9.dp.toPx(), Offset(centerX + gap, centerY))
                    }
                }
                Box(modifier = Modifier.background(separatorColor))
                Box(modifier = Modifier.clickable(onClick = onCloseClick)) {
                    Canvas(modifier = Modifier.size(22.dp)) {
                        val center = Offset(size.width / 2, size.height / 2)
                        drawCircle(
                            color = iconColor,
                            radius = 7.8.dp.toPx(),
                            center = center,
                            style = Stroke(width = 2.4.dp.toPx())
                        )
                        drawCircle(color = iconColor, radius = 3.1.dp.toPx(), center = center)
                    }
                }
            }
        }
    }
}
