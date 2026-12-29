import AppKit
import SwiftUI

// SwiftUI buttons and tap gestures consume the mouse-down needed to start a row drag.
// Recognize a click on the native row, letting the outline view track the drag when it moves.
struct MacSidebarGroupClick: NSViewRepresentable {
    let action: () -> Void

    final class Marker: NSView {
        var action: (() -> Void)?
        private lazy var click: NSClickGestureRecognizer = {
            let gesture = NSClickGestureRecognizer(target: self, action: #selector(toggle))
            gesture.delaysPrimaryMouseButtonEvents = true
            return gesture
        }()

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            attach()
        }

        func attach() {
            var row = window == nil ? nil : superview
            while let parent = row, !(parent is NSTableRowView) { row = parent.superview }
            guard click.view !== row else { return }
            click.view?.removeGestureRecognizer(click)
            row?.addGestureRecognizer(click)
        }

        func detach() {
            click.view?.removeGestureRecognizer(click)
            action = nil
        }

        @objc private func toggle() { action?() }
    }

    func makeNSView(context: Context) -> Marker { Marker() }

    func updateNSView(_ view: Marker, context: Context) {
        view.action = action
        view.attach()
    }

    static func dismantleNSView(_ view: Marker, coordinator: ()) {
        view.detach()
    }
}
