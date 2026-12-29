import SwiftUI
import UIKit

// A SwiftUI List owns its own drop interaction. Register on the individual cell so
// the same finger location drives the insertion line and the final destination.
struct SidebarRowDrop: UIViewRepresentable {
    let row: ListSidebarLayout.Row
    let layout: ListSidebarLayout
    @Binding var preview: ListSidebarLayout.Drop?
    let commit: @MainActor (SidebarDrag, ListSidebarLayout.Destination) -> Void

    func makeUIView(context: Context) -> Marker { Marker(self) }
    func updateUIView(_ marker: Marker, context: Context) { marker.rowDrop = self }
    static func dismantleUIView(_ marker: Marker, coordinator: ()) { marker.detach() }

    final class Marker: UIView, UIDropInteractionDelegate {
        var rowDrop: SidebarRowDrop
        private lazy var receiver = UIDropInteraction(delegate: self)

        init(_ rowDrop: SidebarRowDrop) {
            self.rowDrop = rowDrop
            super.init(frame: .zero)
            isUserInteractionEnabled = false
        }

        required init?(coder: NSCoder) { nil }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            detach()
            guard window != nil else { return }
            var ancestor = superview
            while let view = ancestor {
                if let cell = view as? UICollectionViewCell {
                    cell.contentView.addInteraction(receiver)
                    return
                }
                ancestor = view.superview
            }
        }

        func detach() {
            receiver.view?.removeInteraction(receiver)
        }

        func dropInteraction(_ interaction: UIDropInteraction, canHandle session: any UIDropSession) -> Bool {
            session.localDragSession != nil && session.items.count == 1 &&
                session.hasItemsConforming(toTypeIdentifiers: [SidebarListDrag.contentType.identifier, SidebarDrag.groupType.identifier])
        }

        private func drop(_ session: any UIDropSession) -> ListSidebarLayout.Drop? {
            guard let view = receiver.view, view.bounds.height > 0 else { return nil }
            return rowDrop.layout.drop(
                over: rowDrop.row,
                draggingList: session.hasItemsConforming(toTypeIdentifiers: [SidebarListDrag.contentType.identifier]),
                fraction: session.location(in: view).y / view.bounds.height
            )
        }

        func dropInteraction(_ interaction: UIDropInteraction, sessionDidUpdate session: any UIDropSession) -> UIDropProposal {
            let next = drop(session)
            if rowDrop.preview != next { rowDrop.preview = next }
            return UIDropProposal(operation: next == nil ? .cancel : .move)
        }

        func dropInteraction(_ interaction: UIDropInteraction, sessionDidExit session: any UIDropSession) {
            rowDrop.preview = nil
        }

        func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnd session: any UIDropSession) {
            rowDrop.preview = nil
        }

        func dropInteraction(_ interaction: UIDropInteraction, performDrop session: any UIDropSession) {
            rowDrop.preview = nil
            guard let provider = session.items.first?.itemProvider, let target = drop(session)?.target else { return }
            let commit = rowDrop.commit
            _ = provider.loadTransferable(type: SidebarDrag.self) { result in
                guard case .success(let item) = result else { return }
                Task { @MainActor in commit(item, target) }
            }
        }
    }
}
