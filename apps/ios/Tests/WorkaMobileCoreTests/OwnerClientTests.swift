import Foundation
import XCTest
@testable import WorkaMobileCore

final class OwnerClientTests: XCTestCase {
    private var token: String { "wa_pair.11111111-1111-4111-8111-111111111111." + String(repeating:"A",count:43) }
    func testInvitationHasExactOriginAndNeverBecomesWebNavigation() throws {
        let targeted = try PairingInvitation(link: "https://owner.example.com/pair?desktop=desktop-a#" + token, allowsLoopbackHTTP: false)
        XCTAssertEqual(targeted.desktopId, "desktop-a")
        XCTAssertEqual(targeted.policy.baseURL.absoluteString, "https://owner.example.com/")
        XCTAssertThrowsError(try PairingInvitation(link: "https://owner.example.com/pair?desktop=a&desktop=b#" + token, allowsLoopbackHTTP: false))
        XCTAssertThrowsError(try PairingInvitation(link: "https://owner.example.com/pair?desktop=#" + token, allowsLoopbackHTTP: false))
        let invite = try PairingInvitation(link:"https://owner.example.com/pair#" + token,allowsLoopbackHTTP:false)
        XCTAssertEqual(invite.policy.workbenchURL.absoluteString,"https://owner.example.com/workbench/")
        XCTAssertNil(URLComponents(url:invite.policy.baseURL,resolvingAgainstBaseURL:false)?.fragment)
        for value in ["https://owner.example.com/pair?ticket=x#" + token,"https://user:password@owner.example.com/pair#" + token,"http://192.0.2.1/pair#" + token,"https://owner.example.com/other#" + token,"https://owner.example.com/pair#wa_share.invalid"] {
            XCTAssertThrowsError(try PairingInvitation(link:value,allowsLoopbackHTTP:true))
        }
        XCTAssertThrowsError(try PairingInvitation(link:"http://127.0.0.1:43210/pair#" + token,allowsLoopbackHTTP:false))
    }
    func testWebBootstrapUsesOnlyPostBodyAndFixedDestination() throws {
        let policy = try ConnectionPolicy(address:"https://owner.example.com",allowsLoopbackHTTP:false)
        let value = ["mobileTransportVersion":1,"ticket":String(repeating:"B",count:43),"expiresAt":ISO8601DateFormatter().string(from: Date().addingTimeInterval(60)),"origin":"https://owner.example.com","destination":"/workbench/"] as [String:Any]
        let bootstrap = try JSONDecoder().decode(WebBootstrap.self,from:JSONSerialization.data(withJSONObject:value))
        let request = try bootstrap.request(policy:policy)
        XCTAssertEqual(request.httpMethod,"POST");XCTAssertNil(request.url?.query);XCTAssertNil(request.url?.fragment)
        XCTAssertNil(request.value(forHTTPHeaderField:"Authorization"))
        XCTAssertEqual(request.value(forHTTPHeaderField:"Origin"),"https://owner.example.com")
        XCTAssertEqual(request.url?.path,"/remote/v1/native/web-session")
        let body = try XCTUnwrap(request.httpBody)
        XCTAssertEqual((try JSONSerialization.jsonObject(with:body) as? [String:String]),["ticket":bootstrap.ticket])
        XCTAssertNil(request.value(forHTTPHeaderField:"X-Worka-Desktop"))
        let targeted = try bootstrap.request(policy:policy, desktopId:"legacy-desktop")
        XCTAssertEqual(targeted.value(forHTTPHeaderField:"X-Worka-Desktop"),"legacy-desktop")
        XCTAssertEqual((try JSONSerialization.jsonObject(with:XCTUnwrap(targeted.httpBody)) as? [String:String]),["ticket":bootstrap.ticket])
        XCTAssertThrowsError(try bootstrap.request(policy:policy, desktopId:"bad\ntarget"))
        var wrong = value;wrong["destination"]="https://elsewhere.example.com/"
        XCTAssertThrowsError(try JSONDecoder().decode(WebBootstrap.self,from:JSONSerialization.data(withJSONObject:wrong)).request(policy:policy))
        wrong=value;wrong["mobileTransportVersion"]=2
        XCTAssertThrowsError(try JSONDecoder().decode(WebBootstrap.self,from:JSONSerialization.data(withJSONObject:wrong)).request(policy:policy))
        wrong=value;wrong["origin"]="https://other.example.com"
        XCTAssertThrowsError(try JSONDecoder().decode(WebBootstrap.self,from:JSONSerialization.data(withJSONObject:wrong)).request(policy:policy))
        wrong=value;wrong["expiresAt"]="2099-01-01T00:00:00Z"
        XCTAssertThrowsError(try JSONDecoder().decode(WebBootstrap.self,from:JSONSerialization.data(withJSONObject:wrong)).request(policy:policy))
        let serverFormatter = ISO8601DateFormatter()
        serverFormatter.formatOptions.insert(.withFractionalSeconds)
        var serverValue = value
        serverValue["expiresAt"] = serverFormatter.string(from: Date().addingTimeInterval(60))
        XCTAssertNoThrow(try JSONDecoder().decode(WebBootstrap.self,from:JSONSerialization.data(withJSONObject:serverValue)).request(policy:policy))
        serverValue["expiresAt"] = serverFormatter.string(from: Date().addingTimeInterval(-1))
        XCTAssertThrowsError(try JSONDecoder().decode(WebBootstrap.self,from:JSONSerialization.data(withJSONObject:serverValue)).request(policy:policy))
    }
    func testNativeCredentialsUseDistinctKeychainNamespacesAndOrigin() throws {
        let id=UUID().uuidString,origin=URL(string:"https://keychain-fixture.example.com")!
        let device=DeviceCredential(origin:origin,instanceId:id),owner=DeviceCredential(origin:origin,instanceId:id,namespace:.owner)
        let other=DeviceCredential(origin:URL(string:"https://other-fixture.example.com")!,instanceId:id)
        defer { try? device.remove();try? owner.remove();try? other.remove() }
        try device.save("synthetic-device");try owner.save("synthetic-owner")
        XCTAssertEqual(try device.load(),"synthetic-device");XCTAssertEqual(try owner.load(),"synthetic-owner")
        XCTAssertThrowsError(try other.load());try device.remove();XCTAssertEqual(try owner.load(),"synthetic-owner")
    }
}
