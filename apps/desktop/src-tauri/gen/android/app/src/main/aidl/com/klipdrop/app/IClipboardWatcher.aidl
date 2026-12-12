package com.klipdrop.app;

import com.klipdrop.app.IClipboardCallback;

interface IClipboardWatcher {
    void registerCallback(IClipboardCallback callback);
    void destroy();
}
