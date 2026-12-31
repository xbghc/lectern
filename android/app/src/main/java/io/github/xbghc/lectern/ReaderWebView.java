package io.github.xbghc.lectern;

import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Rect;
import android.util.AttributeSet;
import android.view.ActionMode;
import android.view.Menu;
import android.view.MenuItem;
import android.view.View;
import android.webkit.WebView;

/** Keep WebView's native selection toolbar (copy, select all, share, etc.) and add Explain in the reader. */
public class ReaderWebView extends WebView {
    private static final int MENU_EXPLAIN = 0x4c454354;

    public ReaderWebView(Context context) {
        this(context, null);
    }

    public ReaderWebView(Context context, AttributeSet attrs) {
        super(context, attrs);
        // The full-screen view must not draw a page-sized native focus highlight.
        // Individual HTML controls retain their accessible CSS focus rings.
        setDefaultFocusHighlightEnabled(false);
        // Match WebView's base surface to Theme.Lectern / theme.css (--bg) so cold start
        // and cross-page navigations (index <-> read <-> options <-> chat) never flash white in dark mode.
        syncSurfaceBackground(getResources().getConfiguration());
    }

    @Override
    public ActionMode startActionMode(ActionMode.Callback callback, int type) {
        return super.startActionMode(wrapSelectionMenu(callback), type);
    }

    @Override
    public ActionMode startActionMode(ActionMode.Callback callback) {
        return super.startActionMode(wrapSelectionMenu(callback));
    }

    private ActionMode.Callback wrapSelectionMenu(ActionMode.Callback delegate) {
        if (delegate == null) return null;
        String url = getUrl();
        if (url == null || !url.startsWith(MainActivity.READER)) return delegate;
        return new ActionMode.Callback2() {
            private void ensureExplainItem(Menu menu) {
                if (menu != null && menu.findItem(MENU_EXPLAIN) == null) {
                    menu.add(Menu.NONE, MENU_EXPLAIN, 0, "Explain")
                            .setShowAsAction(MenuItem.SHOW_AS_ACTION_ALWAYS);
                }
            }

            @Override
            public boolean onCreateActionMode(ActionMode mode, Menu menu) {
                boolean created = delegate.onCreateActionMode(mode, menu);
                if (created) ensureExplainItem(menu);
                return created;
            }

            @Override
            public boolean onPrepareActionMode(ActionMode mode, Menu menu) {
                boolean updated = delegate.onPrepareActionMode(mode, menu);
                ensureExplainItem(menu);
                return updated;
            }

            @Override
            public boolean onActionItemClicked(ActionMode mode, MenuItem item) {
                if (item.getItemId() == MENU_EXPLAIN) {
                    evaluateJavascript("window.__lecternExplainSelection&&window.__lecternExplainSelection()", null);
                    mode.finish();
                    return true;
                }
                return delegate.onActionItemClicked(mode, item);
            }

            @Override
            public void onDestroyActionMode(ActionMode mode) {
                delegate.onDestroyActionMode(mode);
            }

            @Override
            public void onGetContentRect(ActionMode mode, View view, Rect outRect) {
                if (delegate instanceof ActionMode.Callback2) {
                    ((ActionMode.Callback2) delegate).onGetContentRect(mode, view, outRect);
                } else {
                    super.onGetContentRect(mode, view, outRect);
                }
            }
        };
    }

    @Override
    protected void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        syncSurfaceBackground(newConfig);
    }

    private void syncSurfaceBackground(Configuration config) {
        boolean night = config != null
                && (config.uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        setBackgroundColor(getContext().getColor(night ? R.color.ink : R.color.paper));
    }
}
