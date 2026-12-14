function replaceOnce(contents, original, replacement, description) {
  if (contents.split(original).length !== 2) {
    throw new Error(`Pinned Android navigation layout changed (${description}); refusing an approximate patch.`);
  }
  return contents.replace(original, () => replacement);
}

function patchAndroidMenuGeometry(contents) {
  const withTrailingSpacing = replaceOnce(contents,
    "const val TRAILING_SPACING_DP = 10", "const val TRAILING_SPACING_DP = 7", "capsule trailing spacing");
  return replaceOnce(withTrailingSpacing,
    "const val NAVIGATION_BAR_CONTENT_HEIGHT_DP = 64", "const val NAVIGATION_BAR_CONTENT_HEIGHT_DP = 44", "navigation content height");
}

function patchAndroidNavigationBar(contents) {
  let styledContents = replaceOnce(contents,
    "import androidx.compose.ui.text.style.TextAlign\n",
    "import androidx.compose.ui.text.style.TextAlign\nimport androidx.compose.ui.text.style.TextOverflow\n", "title overflow import");
  for (const unusedImport of ["CenterAlignedTopAppBar", "TopAppBarDefaults"]) {
    styledContents = replaceOnce(styledContents, `import androidx.compose.material3.${unusedImport}\n`, "", `${unusedImport} import`);
  }
  styledContents = replaceOnce(styledContents, "                        CenterAlignedTopAppBar(\n",
    "                        MiniProgramNavigationBar(\n", "native navigation component");
  styledContents = replaceOnce(styledContents,
    "style = TextStyle(fontSize = 20.sp, fontWeight = FontWeight.Bold, color = navigationBarTextColor.value)",
    "style = TextStyle(fontSize = 17.sp, fontWeight = FontWeight.Medium, color = navigationBarTextColor.value),\n                                        maxLines = 1,\n                                        overflow = TextOverflow.Ellipsis",
    "navigation title typography");
  styledContents = replaceOnce(styledContents,
    "                            colors = TopAppBarDefaults.topAppBarColors(\n                                containerColor = navBarBgColor\n                            ),\n",
    "                            backgroundColor = navBarBgColor,\n", "configured navigation background");
  styledContents = replaceOnce(styledContents,
    "                                        IconButton(onClick = {\n                                            handleUserBackPress()\n                                        }) {",
    "                                        IconButton(modifier = Modifier.size(44.dp), onClick = {\n                                            handleUserBackPress()\n                                        }) {", "back button bounds");
  styledContents = replaceOnce(styledContents,
    'contentDescription = "Back",\n                                                tint = navigationBarTextColor.value,\n                                                modifier = Modifier.size(30.dp)',
    'contentDescription = "Back",\n                                                tint = navigationBarTextColor.value,\n                                                modifier = Modifier.size(24.dp)', "back icon size");
  styledContents = replaceOnce(styledContents,
    "                                        IconButton(onClick = { navigateHome() }) {",
    "                                        IconButton(modifier = Modifier.size(44.dp), onClick = { navigateHome() }) {", "home button bounds");
  styledContents = replaceOnce(styledContents,
    "                            },\n                            actions = {\n                                Spacer(modifier = Modifier.width(MenuButtonLayout.TRAILING_OCCUPIED_WIDTH_DP.dp))\n                            }\n",
    "                            }\n", "symmetric title space");
  const capsuleDeclaration = "    @Composable\n    private fun MiniProgramCapsuleButton(\n";
  const navigationComponent = `    @Composable
    private fun MiniProgramNavigationBar(
        title: @Composable () -> Unit,
        backgroundColor: Color,
        navigationIcon: @Composable () -> Unit,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .background(backgroundColor)
                .padding(top = ComposeWindowInsets.statusBars.asPaddingValues().calculateTopPadding())
        ) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(MenuButtonLayout.NAVIGATION_BAR_CONTENT_HEIGHT_DP.dp)
            ) {
                // Equal insets keep the title centered when back/home and capsule widths differ.
                Box(
                    modifier = Modifier
                        .align(Alignment.Center)
                        .padding(horizontal = (MenuButtonLayout.TRAILING_OCCUPIED_WIDTH_DP + 2).dp)
                ) { title() }
                Box(modifier = Modifier.align(Alignment.CenterStart)) { navigationIcon() }
            }
        }
    }

`;
  styledContents = replaceOnce(styledContents, capsuleDeclaration,
    `${navigationComponent}${capsuleDeclaration}`, "compact navigation layout");
  styledContents = replaceOnce(styledContents,
    "        val borderColor = Color(0xFFE5E5E5)\n        val separatorColor = Color(0xFFE9E9E9)\n",
    "        val borderColor = iconColor.copy(alpha = 0.16f)\n        val separatorColor = iconColor.copy(alpha = 0.20f)\n", "foreground-aware capsule outline");
  styledContents = replaceOnce(styledContents,
    "                // Elevation shadows fill the outline and would darken translucent backgrounds.\n                .shadow(if (backgroundColor.alpha == 1f) 1.dp else 0.dp, shape, clip = false)\n",
    "", "flat capsule appearance");
  styledContents = replaceOnce(styledContents,
    "                        drawCircle(iconColor, 1.9.dp.toPx(), Offset(centerX - gap, centerY))\n                        drawCircle(iconColor, 3.2.dp.toPx(), Offset(centerX, centerY))\n                        drawCircle(iconColor, 1.9.dp.toPx(), Offset(centerX + gap, centerY))",
    "                        drawCircle(iconColor, 1.7.dp.toPx(), Offset(centerX - gap, centerY))\n                        drawCircle(iconColor, 2.5.dp.toPx(), Offset(centerX, centerY))\n                        drawCircle(iconColor, 1.7.dp.toPx(), Offset(centerX + gap, centerY))",
    "capsule menu icon weight");
  styledContents = replaceOnce(styledContents, "radius = 7.8.dp.toPx(),", "radius = 7.dp.toPx(),", "capsule close outline radius");
  styledContents = replaceOnce(styledContents, "style = Stroke(width = 2.4.dp.toPx())", "style = Stroke(width = 1.7.dp.toPx())", "capsule close outline stroke");
  return replaceOnce(styledContents, "radius = 3.1.dp.toPx(),", "radius = 2.5.dp.toPx(),", "capsule close center radius");
}

function patchAndroidMenuGeometryTest(contents) {
  let styledContents = replaceOnce(contents, "assertEquals(399, rect.right)", "assertEquals(402, rect.right)", "capsule right expectation");
  styledContents = replaceOnce(styledContents, "assertEquals(312, rect.left)", "assertEquals(315, rect.left)", "capsule left expectation");
  return replaceOnce(styledContents, "assertEquals(64, rect.top)", "assertEquals(54, rect.top)", "capsule top expectation");
}

module.exports = { patchAndroidMenuGeometry, patchAndroidNavigationBar, patchAndroidMenuGeometryTest };
