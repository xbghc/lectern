package io.github.xbghc.lectern;

import android.content.Context;
import android.content.res.Configuration;
import android.util.AttributeSet;
import android.webkit.WebView;

/** Keep WebView's native selection toolbar (copy, select all, share, etc.). */
public class ReaderWebView extends WebView {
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
