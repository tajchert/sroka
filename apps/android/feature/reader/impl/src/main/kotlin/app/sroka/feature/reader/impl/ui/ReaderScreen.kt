package app.sroka.feature.reader.impl.ui

import app.sroka.core.designsystem.icon.SrokaIcons
import android.content.Context
import android.content.Intent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.MenuDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Button
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import kotlinx.coroutines.delay
import androidx.compose.ui.keepScreenOn
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import app.sroka.core.designsystem.theme.srokaColors
import app.sroka.core.designsystem.theme.srokaColorsFor
import app.sroka.core.model.ItemKind
import app.sroka.core.model.ParseStatus
import app.sroka.feature.reader.impl.ReaderEvent
import app.sroka.feature.reader.impl.ReaderHeader
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toArgb
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.material3.ScaffoldDefaults
import app.sroka.feature.reader.impl.ReaderPaneStyle
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import app.sroka.core.model.ItemStatus
import app.sroka.core.ui.tags.EditTagsSheet
import app.sroka.core.ui.openExternalLink
import app.sroka.feature.reader.impl.NotDownloadedReason
import app.sroka.feature.reader.impl.R
import app.sroka.feature.reader.impl.ReaderHtml
import app.sroka.core.ui.posture.ReaderLayout
import app.sroka.core.ui.posture.rememberReaderLayout
import app.sroka.core.ui.posture.localSplit
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import kotlin.math.roundToInt
import app.sroka.feature.reader.impl.minutesLeft
import app.sroka.feature.reader.impl.FailureReason
import app.sroka.feature.reader.impl.failureReason
import app.sroka.feature.reader.impl.isPreviewOnly
import app.sroka.feature.reader.impl.textSizePx
import androidx.compose.foundation.layout.statusBars
import androidx.compose.ui.platform.LocalDensity
import app.sroka.feature.reader.impl.ReaderUiState
import app.sroka.feature.reader.impl.ReaderViewModel
import app.sroka.feature.reader.impl.resolveTheme

/**
 * Reader screen.
 *
 * @param onBack leave the reader
 * @param onArchived the item was archived; caller pops and shows an undo snackbar (defaults to [onBack])
 * @param onArchivedNext "Archive & next" archived this item: caller opens the next one and offers undo
 * @param isExpanded list pane collapsed (R14.3); [onToggleExpanded] shows the expand/show-list button (detail pane only)
 * @param detailPane true while shown in the two-pane detail card (R13): no back arrow, transparent
 *   bars, the page background follows the card and the article column is wider-pane styled
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ReaderScreen(
    viewModel: ReaderViewModel,
    articlesDir: java.io.File,
    onBack: () -> Unit,
    onArchived: (itemId: String) -> Unit,
    itemId: String,
    detailPane: Boolean = false,
    paneWidthDp: Int = Int.MAX_VALUE,
    isExpanded: Boolean = false,
    onToggleExpanded: (() -> Unit)? = null,
    onOpenItem: (itemId: String) -> Unit = {},
    onArchivedNext: (archivedId: String, nextId: String) -> Unit = { _, nextId -> onOpenItem(nextId) },
) {
    val context = LocalContext.current
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val item by viewModel.item.collectAsStateWithLifecycle()
    val prefs by viewModel.preferences.collectAsStateWithLifecycle()
    val recentTags by viewModel.recentTags.collectAsStateWithLifecycle()
    val progress by viewModel.progress.collectAsStateWithLifecycle()
    val offline by viewModel.offline.collectAsStateWithLifecycle()
    val refreshing by viewModel.refreshing.collectAsStateWithLifecycle()
    val snackbarHost = remember { SnackbarHostState() }
    val upNext by viewModel.upNext.collectAsStateWithLifecycle()
    val endNext by viewModel.endNext.collectAsStateWithLifecycle()
    val atEnd by viewModel.atEnd.collectAsStateWithLifecycle()
    val layout = rememberReaderLayout()
    // Hinge bounds are window coordinates: convert into this container's space once it is laid out.
    var container by remember { mutableStateOf<IntArray?>(null) }
    val isPdf = item?.kind == ItemKind.PDF
    val tabletop = (layout as? ReaderLayout.Tabletop)?.takeUnless { isPdf }?.let { t ->
        container?.let { c -> localSplit(t.hingeTopPx, t.hingeBottomPx, c[0], c[1]) }
    }
    val tabletopRequested = layout is ReaderLayout.Tabletop && !isPdf
    var scrubRequest by remember { mutableStateOf<ScrubRequest?>(null) }
    var scrollTopSignal by remember { mutableStateOf(0) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle

    var leaving by remember { mutableStateOf(false) }
    val leave: () -> Unit = {
        if (!leaving) {
            leaving = true
            viewModel.flushProgress()
            onBack()
        }
    }

    // Save the reading position whenever the screen stops (also covers process death).
    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) viewModel.flushProgress()
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    LaunchedEffect(state) {
        if (state is ReaderUiState.Missing) leave()
    }

    // "Keep" hides the finish card until the reader scrolls away from the end and back.
    var endCardKept by remember(itemId) { mutableStateOf(false) }
    LaunchedEffect(atEnd) { if (!atEnd) endCardKept = false }

    var menuOpen by remember { mutableStateOf(false) }
    var showTags by remember { mutableStateOf(false) }
    var showAppearance by remember { mutableStateOf(false) }
    var showDelete by remember { mutableStateOf(false) }
    val scrollBehavior = TopAppBarDefaults.enterAlwaysScrollBehavior()
    val originalUrl = item?.url

    val msgRefreshed = stringResource(R.string.feature_reader_refreshed)
    val msgRefreshedPartial = stringResource(R.string.feature_reader_refreshed_partial)
    val msgRefreshFailed = stringResource(R.string.feature_reader_refresh_failed)
    val resources = LocalResources.current
    val msgStartOver = stringResource(R.string.feature_reader_start_over)
    val msgPartial = stringResource(
        if (isPreviewOnly(item?.parseError)) R.string.feature_reader_preview_only else R.string.feature_reader_partial_warning,
    )
    val msgMinRead = item?.readingMinutes?.let { stringResource(R.string.feature_reader_min_read_prefix, it) }.orEmpty()
    LaunchedEffect(viewModel) {
        viewModel.events.collect { event ->
            when (event) {
                is ReaderEvent.RefreshSettled -> snackbarHost.showSnackbar(
                    when (event.result) {
                        ParseStatus.OK -> msgRefreshed
                        ParseStatus.PARTIAL -> msgRefreshedPartial
                        else -> msgRefreshFailed
                    },
                )
                is ReaderEvent.ResumedFromProgress -> {
                    val result = snackbarHost.showSnackbar(
                        message = resources.getString(R.string.feature_reader_continued, (event.progress * 100).roundToInt()),
                        actionLabel = msgStartOver,
                        duration = SnackbarDuration.Long,
                    )
                    if (result == SnackbarResult.ActionPerformed) {
                        viewModel.startOver()
                        scrollTopSignal++
                    }
                }
            }
        }
    }
    LaunchedEffect(state is ReaderUiState.Ready) {
        if (state is ReaderUiState.Ready) viewModel.onArticleShown()
    }
    val settledPartial = remember { booleanArrayOf(false) }
    item?.parseStatus?.takeIf { it != ParseStatus.PENDING }?.let { settledPartial[0] = it == ParseStatus.PARTIAL }

    // Keep the screen on while reading; scrolling (or a PDF page change) moves the progress and restarts
    // the timer, so a reader left open and untouched still lets the screen time out.
    var keepAwake by remember { mutableStateOf(true) }
    LaunchedEffect(progress) {
        keepAwake = true
        delay(KEEP_AWAKE_IDLE_MS)
        keepAwake = false
    }

    val cardArgb = MaterialTheme.colorScheme.surfaceContainerLow.toArgb()
    val systemDark = MaterialTheme.colorScheme.background.luminance() < 0.5f
    val theme = resolveTheme(prefs.readerTheme, systemDark)
    val endPaddingPx = if (tabletopRequested) ReaderHtml.DEFAULT_END_PADDING_PX else ReaderHtml.END_CARD_PADDING_PX
    Scaffold(
        modifier = if (keepAwake) Modifier.keepScreenOn() else Modifier,
        containerColor = if (detailPane) Color.Transparent else MaterialTheme.colorScheme.background,
        contentWindowInsets = if (detailPane) WindowInsets(0) else ScaffoldDefaults.contentWindowInsets,
        snackbarHost = { SnackbarHost(snackbarHost) },
        topBar = {
            if (!tabletopRequested) Column {
                TopAppBar(
                    title = {},
                    navigationIcon = {
                        if (!detailPane) {
                            IconButton(onClick = leave) {
                                Icon(SrokaIcons.ArrowBack, stringResource(R.string.feature_reader_back))
                            }
                        }
                    },
                    actions = {
                        val current = item
                        if (detailPane && onToggleExpanded != null) {
                            IconButton(onClick = onToggleExpanded) {
                                Icon(
                                    if (isExpanded) SrokaIcons.CloseFullscreen else SrokaIcons.OpenInFull,
                                    stringResource(
                                        if (isExpanded) R.string.feature_reader_show_list else R.string.feature_reader_expand,
                                    ),
                                )
                            }
                        }
                        if (current != null) {
                            if (!isPdf) {
                                IconButton(onClick = { showAppearance = true }) {
                                    Icon(SrokaIcons.FormatSize, stringResource(R.string.feature_reader_appearance))
                                }
                            }
                            IconButton(onClick = viewModel::toggleFavorite) {
                                Icon(
                                    if (current.isFavorite) SrokaIcons.StarFilled else SrokaIcons.Star,
                                    stringResource(
                                        if (current.isFavorite) R.string.feature_reader_unfavorite else R.string.feature_reader_favorite,
                                    ),
                                    tint = if (current.isFavorite) MaterialTheme.srokaColors.progress else LocalContentColor.current,
                                )
                            }
                            val archived = current.status == ItemStatus.ARCHIVED
                            IconButton(onClick = {
                                viewModel.flushProgress()
                                viewModel.toggleArchive { nowArchived ->
                                    if (nowArchived && !leaving) {
                                        leaving = true
                                        onArchived(itemId)
                                    }
                                }
                            }) {
                                Icon(
                                    if (archived) SrokaIcons.Unarchive else SrokaIcons.Archive,
                                    stringResource(if (archived) R.string.feature_reader_unarchive else R.string.feature_reader_archive),
                                )
                            }
                            Box {
                                IconButton(onClick = { menuOpen = true }) {
                                    Icon(SrokaIcons.MoreVert, stringResource(R.string.feature_reader_more))
                                }
                                DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                                    ReaderMenuItem(R.string.feature_reader_edit_tags, SrokaIcons.Label) {
                                        menuOpen = false; showTags = true
                                    }
                                    if (isPdf) {
                                        val pdf = (state as? ReaderUiState.PdfReady)?.file
                                        ReaderMenuItem(R.string.feature_reader_share_pdf, SrokaIcons.Share, enabled = pdf != null) {
                                            menuOpen = false; pdf?.let { sharePdf(context, it, current.displayTitle) }
                                        }
                                        ReaderMenuItem(R.string.feature_reader_open_with, SrokaIcons.OpenInNew, enabled = pdf != null) {
                                            menuOpen = false; pdf?.let { openPdfExternally(context, it) }
                                        }
                                    } else {
                                        ReaderMenuItem(R.string.feature_reader_share, SrokaIcons.Share) {
                                            menuOpen = false; shareUrl(context, current.url)
                                        }
                                        ReaderMenuItem(R.string.feature_reader_open_browser, SrokaIcons.OpenInNew) {
                                            menuOpen = false; openExternalLink(context, current.url)
                                        }
                                        ReaderMenuItem(R.string.feature_reader_refresh, SrokaIcons.Refresh, enabled = !offline) {
                                            menuOpen = false; viewModel.refresh()
                                        }
                                    }
                                    HorizontalDivider(Modifier.padding(vertical = 4.dp))
                                    ReaderMenuItem(
                                        R.string.feature_reader_delete,
                                        SrokaIcons.Delete,
                                        tint = MaterialTheme.colorScheme.error,
                                    ) { menuOpen = false; showDelete = true }
                                }
                            }
                        }
                    },
                    scrollBehavior = scrollBehavior,
                    windowInsets = if (detailPane) WindowInsets(0) else TopAppBarDefaults.windowInsets,
                    colors = if (detailPane) {
                        TopAppBarDefaults.topAppBarColors(
                            containerColor = Color.Transparent,
                            scrolledContainerColor = Color.Transparent,
                        )
                    } else {
                        TopAppBarDefaults.topAppBarColors()
                    },
                )
                ReadingProgressLine(progress, readerDark = theme.isDark)
            }
        },
    ) { padding ->
        Box(
            Modifier
                .fillMaxSize()
                .onGloballyPositioned { c ->
                    val top = c.boundsInWindow().top.roundToInt()
                    val h = c.size.height
                    val old = container
                    if (old == null || old[0] != top || old[1] != h) container = intArrayOf(top, h)
                }
                .then(if (!tabletopRequested) Modifier.padding(padding) else Modifier),
        ) {
            when (val s = state) {
                is ReaderUiState.Ready -> {
                    // Wrapped once per article load; later theme/size changes go through script.
                    val headerItem = item
                    val headerSite = headerItem?.let { it.siteName?.takeIf(String::isNotBlank) ?: it.domain }
                    val headerTitle = headerItem?.displayTitle
                    val headerPartial = settledPartial[0]
                    val header = if (headerSite != null && headerTitle != null) {
                        ReaderHeader(
                            site = headerSite,
                            title = headerTitle,
                            metaPrefix = msgMinRead,
                            progress = 0f, // only the wrapped document shows progress; see the copy below
                            partialWarning = if (headerPartial) msgPartial else null,
                        )
                    } else {
                        null
                    }
                    // Keyed on the article only: header changes are pushed into the live page by script.
                    val pane = if (detailPane) ReaderPaneStyle.forWidth(cardArgb, paneWidthDp, centered = isExpanded) else null
                    val wrapped = remember(s.html, s.baseUrl, pane, endPaddingPx) {
                        val restore = viewModel.restorePoint()
                        ReaderHtml.wrap(
                            articleHtml = s.html,
                            baseUrl = s.baseUrl,
                            theme = theme,
                            textScale = prefs.readerTextScale,
                            startAnchor = restore.anchor,
                            startProgress = restore.progress,
                            header = header?.copy(progress = restore.progress),
                            pane = pane,
                            font = prefs.readerFont,
                            lineSpacing = prefs.readerLineSpacing,
                            endPaddingPx = endPaddingPx,
                        )
                    }
                    // A new document starts with the bar fully shown (the previous article may have hidden it).
                    LaunchedEffect(wrapped) { scrollBehavior.state.heightOffset = 0f }
                    var rendererGone by remember(s.html) { mutableStateOf(false) }
                    if (rendererGone) {
                        Centered {
                            Text(
                                stringResource(R.string.feature_reader_renderer_gone),
                                textAlign = TextAlign.Center,
                            )
                            OriginalButton(originalUrl) { openExternalLink(context, it) }
                        }
                    } else ArticleWebView(
                        html = wrapped,
                        baseUrl = s.baseUrl,
                        articlesDir = articlesDir,
                        theme = theme,
                        textScale = prefs.readerTextScale,
                        font = prefs.readerFont,
                        lineSpacing = prefs.readerLineSpacing,
                        onProgress = viewModel::onProgress,
                        onScrollDelta = { dy ->
                            // enterAlways: scrolling down hides the bar, scrolling up shows it.
                            val st = scrollBehavior.state
                            if (st.heightOffsetLimit > -1e6f) st.heightOffset = (st.heightOffset - dy).coerceIn(st.heightOffsetLimit, 0f)
                        },
                        onLinkClick = { openExternalLink(context, it) },
                        onRendererGone = { rendererGone = true },
                        scrollToTopSignal = scrollTopSignal,
                        scrubRequest = scrubRequest,
                        headerScript = header?.let(ReaderHtml::headerScript).orEmpty(),
                        backgroundArgb = if (detailPane) cardArgb else theme.backgroundArgb,
                        modifier = if (tabletop != null) {
                            val density = LocalDensity.current
                            val statusBar = with(density) { WindowInsets.statusBars.getTop(density).toDp() }
                            Modifier.tabletopArticle(statusBar, with(density) { tabletop.topPx.toDp() })
                        } else {
                            Modifier.fillMaxSize()
                        },
                    )
                }
                is ReaderUiState.PdfReady -> PdfViewer(
                    file = s.file,
                    initialPage = viewModel.restorePoint().anchor ?: 0,
                    onPage = viewModel::onPdfPage,
                    onUnreadable = {
                        Button(onClick = { openPdfExternally(context, s.file) }) {
                            Text(stringResource(R.string.feature_reader_open_with))
                        }
                    },
                )
                ReaderUiState.Loading, ReaderUiState.Missing -> Unit
                ReaderUiState.Downloading -> Centered {
                    CircularProgressIndicator()
                    Text(stringResource(if (isPdf) R.string.feature_reader_downloading_pdf else R.string.feature_reader_downloading))
                }
                is ReaderUiState.NotDownloaded -> Centered {
                    Text(
                        stringResource(R.string.feature_reader_not_downloaded_offline_title),
                        style = MaterialTheme.typography.titleMedium,
                        textAlign = TextAlign.Center,
                    )
                    Text(
                        stringResource(
                            when (s.reason) {
                                NotDownloadedReason.OFFLINE -> R.string.feature_reader_not_downloaded_offline
                                NotDownloadedReason.SIGN_IN -> R.string.feature_reader_not_downloaded_signin
                                NotDownloadedReason.ERROR -> R.string.feature_reader_not_downloaded_error
                            },
                        ),
                        textAlign = TextAlign.Center,
                    )
                    Button(onClick = viewModel::retryDownload) { Text(stringResource(R.string.feature_reader_try_again)) }
                    if (!isPdf) OriginalButton(originalUrl) { openExternalLink(context, it) }
                }
                ReaderUiState.ParsePending -> Centered {
                    Text(
                        stringResource(R.string.feature_reader_pending_title),
                        style = MaterialTheme.typography.titleMedium,
                    )
                    Text(stringResource(R.string.feature_reader_pending_message), textAlign = TextAlign.Center)
                    OriginalButton(originalUrl) { openExternalLink(context, it) }
                }
                is ReaderUiState.ParseFailed -> Centered {
                    Text(
                        stringResource(R.string.feature_reader_failed_title),
                        style = MaterialTheme.typography.titleMedium,
                    )
                    failureReason(s.error)?.let { Text(stringResource(it.messageRes()), textAlign = TextAlign.Center) }
                    Button(onClick = viewModel::refresh) { Text(stringResource(R.string.feature_reader_try_again)) }
                    OriginalButton(originalUrl) { openExternalLink(context, it) }
                }
            }
            if (tabletop != null && state is ReaderUiState.Ready) {
                val density = LocalDensity.current
                val statusBar = with(density) { WindowInsets.statusBars.getTop(density).toDp() }
                val current = item
                val site = current?.let { it.siteName?.takeIf(String::isNotBlank) ?: it.domain }.orEmpty()
                TabletopChrome(
                    statusBar = statusBar,
                    hingeBottom = with(density) { tabletop.bottomPx.toDp() },
                    titleLine = listOf(site, current?.displayTitle.orEmpty()).filter { it.isNotBlank() }.joinToString(" \u00b7 "),
                    progress = progress,
                ) {
                    TabletopControls(
                        progress = progress,
                        minutesLeft = minutesLeft(current?.readingMinutes, progress),
                        textSizePx = textSizePx(prefs.readerTextScale),
                        isFavorite = current?.isFavorite == true,
                        isArchived = current?.status == ItemStatus.ARCHIVED,
                        upNext = upNext?.let { UpNextCard(it.displayTitle) },
                        onScrub = { f ->
                            scrubRequest = ScrubRequest((scrubRequest?.seq ?: 0) + 1, f)
                            viewModel.onScrub(f)
                        },
                        onTextSmaller = { viewModel.stepTextScale(-1) },
                        onTextLarger = { viewModel.stepTextScale(1) },
                        onFavorite = viewModel::toggleFavorite,
                        onArchive = {
                            viewModel.flushProgress()
                            viewModel.toggleArchive { nowArchived ->
                                if (nowArchived && !leaving) {
                                    leaving = true
                                    onArchived(itemId)
                                }
                            }
                        },
                        onTags = { showTags = true },
                        onReadNext = { upNext?.let { viewModel.flushProgress(); onOpenItem(it.id) } },
                    )
                }
            }
            val finished = item
            val showEndCard = state is ReaderUiState.Ready && !tabletopRequested && atEnd && !endCardKept &&
                finished?.parseStatus == ParseStatus.OK
            AnimatedVisibility(
                visible = showEndCard,
                modifier = Modifier.align(Alignment.BottomCenter),
                enter = fadeIn() + slideInVertically { it / 3 },
                exit = fadeOut(),
            ) {
                if (finished != null) {
                    EndOfArticleCard(
                        minutes = finished.readingMinutes,
                        archived = finished.status == ItemStatus.ARCHIVED,
                        next = endNext,
                        theme = theme,
                        onArchive = {
                            if (!leaving) {
                                leaving = true
                                viewModel.archiveAndNext(
                                    onNext = { onArchivedNext(itemId, it) },
                                    onNoNext = { onArchived(itemId) },
                                )
                            }
                        },
                        onKeep = { endCardKept = true },
                        onOpenNext = { endNext?.let { viewModel.flushProgress(); onOpenItem(it.id) } },
                    )
                }
            }
            if (refreshing) {
                LinearProgressIndicator(Modifier.fillMaxWidth().align(Alignment.TopStart))
            }
        }
    }

    if (showTags) {
        EditTagsSheet(
            initialTags = item?.tags.orEmpty(),
            suggestions = recentTags,
            onSave = { viewModel.setTags(it); showTags = false },
            onDismiss = { showTags = false },
        )
    }
    if (showAppearance) {
        AppearanceSheet(
            preferences = prefs,
            onTheme = viewModel::setReaderTheme,
            onFont = viewModel::setReaderFont,
            onSpacing = viewModel::setReaderLineSpacing,
            onTextScale = viewModel::setTextScale,
            onDismiss = { showAppearance = false },
        )
    }
    if (showDelete) {
        DeleteConfirmDialog(
            onConfirm = { showDelete = false; viewModel.delete() }, // Missing state then closes the screen
            onDismiss = { showDelete = false },
        )
    }
}

private fun FailureReason.messageRes(): Int = when (this) {
    FailureReason.BOT_WALL -> R.string.feature_reader_failed_reason_bot_wall
    FailureReason.PAYWALLED -> R.string.feature_reader_failed_reason_paywalled
    FailureReason.GONE -> R.string.feature_reader_failed_reason_gone
    FailureReason.NO_RESPONSE -> R.string.feature_reader_failed_reason_no_response
    FailureReason.TOO_LARGE -> R.string.feature_reader_failed_reason_too_large
    FailureReason.NOT_ARTICLE -> R.string.feature_reader_failed_reason_not_article
    FailureReason.OWN_SITE -> R.string.feature_reader_failed_reason_own_site
}

@Composable
private fun ReadingProgressLine(progress: Float, readerDark: Boolean) {
    // Follows the reader's effective theme, not the app chrome: blue on light/sepia, yellow on dark.
    val colors = srokaColorsFor(readerDark)
    Box(
        Modifier
            .fillMaxWidth()
            .height(3.dp)
            .background(colors.progressTrack),
    ) {
        Box(
            Modifier
                .fillMaxHeight()
                .fillMaxWidth(progress.coerceIn(0f, 1f))
                .background(colors.readerProgress),
        )
    }
}

@Composable
private fun ReaderMenuItem(
    textRes: Int,
    icon: ImageVector,
    enabled: Boolean = true,
    tint: Color = Color.Unspecified,
    onClick: () -> Unit,
) {
    val color = if (tint == Color.Unspecified) MaterialTheme.colorScheme.onSurface else tint
    DropdownMenuItem(
        text = { Text(stringResource(textRes), color = color) },
        leadingIcon = {
            Icon(
                icon,
                null,
                tint = if (tint == Color.Unspecified) MaterialTheme.colorScheme.onSurfaceVariant else tint,
            )
        },
        enabled = enabled,
        onClick = onClick,
    )
}

@Composable
private fun OriginalButton(url: String?, onOpen: (String) -> Unit) {
    if (url != null) {
        OutlinedButton(onClick = { onOpen(url) }) { Text(stringResource(R.string.feature_reader_open_original)) }
    }
}

@Composable
private fun Centered(content: @Composable () -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(32.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) { content() }
}

private fun shareUrl(context: Context, url: String) {
    val send = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_TEXT, url)
    }
    context.startActivity(Intent.createChooser(send, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
}

/** Authority of the FileProvider declared in the app manifest (`${applicationId}.exports`). */
private fun pdfUri(context: Context, file: java.io.File) =
    androidx.core.content.FileProvider.getUriForFile(context, context.packageName + ".exports", file)

private fun sharePdf(context: Context, file: java.io.File, title: String) {
    val send = Intent(Intent.ACTION_SEND).apply {
        type = "application/pdf"
        putExtra(Intent.EXTRA_STREAM, pdfUri(context, file))
        putExtra(Intent.EXTRA_TITLE, title)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    context.startActivity(Intent.createChooser(send, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
}

private fun openPdfExternally(context: Context, file: java.io.File) {
    val view = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(pdfUri(context, file), "application/pdf")
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    try {
        context.startActivity(Intent.createChooser(view, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    } catch (_: android.content.ActivityNotFoundException) {
        // No PDF viewer installed; nothing more to offer.
    }
}

/** Idle time (no scrolling) after which the reader stops holding the screen on. */
private const val KEEP_AWAKE_IDLE_MS = 5 * 60_000L
